use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use optimizer_core::{
    AssetFormat, AssetHeader, CancelToken, OptimizeContext, OptimizeProgress, OptimizeReport,
    OptimizerError, Pipeline, ProgressReporter, SCHEMA_VERSION, atomic::PartialDir, copc,
    inspect_header, sog, tiles,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::server::{CACHE_ACCESS_MARKER, MountHandle, Mounts, random_id};

// Mounted outputs, including versions larger than this cap, are protected.
// Unmount makes them eligible for LRU eviction.
const CACHE_CAP: u64 = 4 * 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;
// Another app instance may still be writing its staging directory.
const STALE_AGE: Duration = Duration::from_secs(24 * 60 * 60);

type JobResult<T> = Result<T, String>;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAssetHandle {
    pub source_id: String,
    pub name: String,
    pub size_bytes: u64,
    pub kind: &'static str,
    pub format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_url: Option<String>,
    pub can_preview_directly: bool,
    pub needs_optimization: bool,
}

#[derive(Clone)]
struct Source {
    path: PathBuf,
    name: String,
    format: AssetFormat,
    session: u64,
}

#[derive(Default)]
pub struct SourceRegistry(Mutex<HashMap<String, Source>>);

impl SourceRegistry {
    fn register(
        &self,
        path: &Path,
        mounts: &Mounts,
        session: u64,
    ) -> JobResult<DesktopAssetHandle> {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("Invalid asset filename")?;
        let header = inspect_header(path).map_err(|error| error_label(&error))?;
        if header.format == AssetFormat::Ply && header.splat_count.is_none() {
            return Err("PLY files must contain Gaussian splats".into());
        }
        let canonical =
            fs::canonicalize(path).map_err(|_| "Could not resolve the selected asset")?;
        let source_id = random_id().map_err(|_| "Could not allocate an asset handle")?;
        let mut sources = self.0.lock().unwrap();
        if mounts.session() != session {
            return Err("The asset session has ended".into());
        }
        let (can_preview_directly, needs_optimization) = preview(&header);
        let mount = if can_preview_directly {
            Some(
                mounts
                    .mount_in_session(path, session)
                    .map_err(|_| "Could not mount the selected asset")?,
            )
        } else {
            None
        };
        sources.insert(
            source_id.clone(),
            Source {
                path: canonical,
                name: name.into(),
                format: header.format,
                session,
            },
        );
        Ok(asset_handle(
            source_id,
            name.into(),
            &header,
            mount,
            can_preview_directly,
            needs_optimization,
        ))
    }

    fn get(&self, id: &str) -> JobResult<Source> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Unknown local asset handle".into())
    }
}

fn preview(header: &AssetHeader) -> (bool, bool) {
    match header.format {
        AssetFormat::Glb => (header.size_bytes <= 128 * MIB, header.size_bytes > 32 * MIB),
        AssetFormat::Ply => {
            let count = header.vertex_count.unwrap_or(u64::MAX);
            let direct = count <= 3_000_000 && header.size_bytes <= 500 * MIB;
            (direct, !direct || count > 500_000)
        }
        AssetFormat::Las | AssetFormat::Laz => (false, true),
        AssetFormat::Copc | AssetFormat::Sog | AssetFormat::StreamedSog | AssetFormat::Tileset => {
            (true, false)
        }
    }
}

fn asset_handle(
    source_id: String,
    name: String,
    header: &AssetHeader,
    mount: Option<MountHandle>,
    can_preview_directly: bool,
    needs_optimization: bool,
) -> DesktopAssetHandle {
    let (kind, format) = match header.format {
        AssetFormat::Copc => ("points", "copc"),
        AssetFormat::Laz | AssetFormat::Las => ("points", "las"),
        AssetFormat::Glb => ("mesh", "glb"),
        AssetFormat::Tileset => ("mesh", "3dtiles"),
        AssetFormat::Ply => ("splats", "ply"),
        AssetFormat::Sog => ("splats", "sog"),
        AssetFormat::StreamedSog => ("splats", "streamed-sog"),
    };
    let (mount_id, local_url) = mount.map_or((None, None), |mount| {
        (Some(mount.mount_id), Some(mount.url))
    });
    DesktopAssetHandle {
        source_id,
        name,
        size_bytes: header.size_bytes,
        kind,
        format,
        mount_id,
        local_url,
        can_preview_directly,
        needs_optimization,
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OptimizeMode {
    Auto,
    Bundle,
    Streamed,
    Copc,
    Tiles,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOptimizeProgress {
    pub job_id: String,
    #[serde(flatten)]
    pub progress: OptimizeProgress,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopJobStarted {
    pub job_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOptimizeComplete {
    pub job_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replace_layer_id: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount: Option<DesktopAssetHandle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<OptimizeReport>,
}

struct Job {
    id: String,
    replace_layer_id: Option<String>,
    source: Source,
    pipeline: Pipeline,
    sog_mode: sog::SogMode,
    cancel: CancelToken,
    progress: Arc<dyn Fn(DesktopOptimizeProgress) + Send + Sync>,
    complete: Sender<DesktopOptimizeComplete>,
}

#[derive(Default)]
struct Queue {
    waiting: VecDeque<Job>,
    active: Option<(String, CancelToken, Option<String>)>,
    trim: bool,
    stopping: bool,
}

pub struct Jobs {
    sources: SourceRegistry,
    mounts: Mounts,
    queue: Arc<(Mutex<Queue>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl Jobs {
    pub fn start(cache: &Path, mounts: Mounts) -> io::Result<Self> {
        let cache = cache.join("optimized");
        fs::create_dir_all(&cache)?;
        let cache = fs::canonicalize(cache)?;
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(cores.saturating_sub(2).max(1))
            .thread_name(|i| format!("optimizer-cpu-{i}"))
            .build()
            .map_err(io::Error::other)?;
        let queue = Arc::new((Mutex::new(Queue::default()), Condvar::new()));
        let worker = {
            let queue = Arc::clone(&queue);
            let mounts = mounts.clone();
            thread::Builder::new()
                .name("optimizer-queue".into())
                .spawn(move || work(&cache, &mounts, &queue, &pool))?
        };
        Ok(Self {
            sources: SourceRegistry::default(),
            mounts,
            queue,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub fn register(&self, path: &Path) -> JobResult<DesktopAssetHandle> {
        self.register_for_session(path, self.session())
    }

    pub fn session(&self) -> u64 {
        self.mounts.session()
    }

    pub fn register_for_session(&self, path: &Path, session: u64) -> JobResult<DesktopAssetHandle> {
        self.sources.register(path, &self.mounts, session)
    }

    pub fn release_session(&self) {
        let mut sources = self.sources.0.lock().unwrap();
        self.mounts.release_session();
        sources.clear();
        let (queue, wake) = &*self.queue;
        let mut queue = queue.lock().unwrap();
        if let Some((_, token, _)) = &queue.active {
            token.cancel();
        }
        for job in queue.waiting.drain(..) {
            job.cancel.cancel();
            finish(job, Err(OptimizerError::Cancelled), &self.mounts);
        }
        queue.trim = true;
        wake.notify_one();
    }

    pub fn enqueue(
        &self,
        source_id: &str,
        mode: Option<OptimizeMode>,
        replace_layer_id: Option<String>,
        progress: impl Fn(DesktopOptimizeProgress) + Send + Sync + 'static,
    ) -> JobResult<(DesktopJobStarted, Receiver<DesktopOptimizeComplete>)> {
        let source = self.sources.get(source_id)?;
        let (pipeline, sog_mode) = match (source.format, mode.unwrap_or(OptimizeMode::Auto)) {
            (AssetFormat::Las | AssetFormat::Laz, OptimizeMode::Auto | OptimizeMode::Copc) => {
                (Pipeline::Copc, sog::SogMode::Bundle)
            }
            (AssetFormat::Ply, OptimizeMode::Auto | OptimizeMode::Streamed) => {
                (Pipeline::Sog, sog::SogMode::Streamed)
            }
            (AssetFormat::Ply, OptimizeMode::Bundle) => (Pipeline::Sog, sog::SogMode::Bundle),
            (AssetFormat::Glb, OptimizeMode::Auto | OptimizeMode::Tiles) => {
                (Pipeline::Tiles, sog::SogMode::Bundle)
            }
            _ => return Err("This optimization mode is unavailable for the selected asset".into()),
        };
        let id = random_id().map_err(|_| "Could not allocate an optimization job")?;
        let (complete, receiver) = mpsc::channel();
        let (mutex, wake) = &*self.queue;
        let mut queue = mutex.lock().unwrap();
        if queue.stopping {
            return Err("The optimization queue is shutting down".into());
        }
        if source.session != self.mounts.session() {
            return Err("The asset session has ended".into());
        }
        if let Some(layer) = &replace_layer_id
            && (queue
                .active
                .as_ref()
                .is_some_and(|(_, _, active)| active.as_ref() == Some(layer))
                || queue
                    .waiting
                    .iter()
                    .any(|job| job.replace_layer_id.as_ref() == Some(layer)))
        {
            return Err("This layer already has an optimization job".into());
        }
        let job = Job {
            id: id.clone(),
            replace_layer_id,
            source,
            pipeline,
            sog_mode,
            cancel: CancelToken::new(),
            progress: Arc::new(progress),
            complete,
        };
        queue.waiting.push_back(job);
        wake.notify_one();
        Ok((DesktopJobStarted { job_id: id }, receiver))
    }

    pub fn cancel(&self, id: &str) {
        let mut queue = self.queue.0.lock().unwrap();
        if let Some((active, token, _)) = &queue.active
            && active == id
        {
            token.cancel();
        }
        if let Some(index) = queue.waiting.iter().position(|job| job.id == id) {
            let job = queue.waiting.remove(index).unwrap();
            job.cancel.cancel();
            finish(job, Err(OptimizerError::Cancelled), &self.mounts);
        }
    }

    pub fn release_mount(&self, id: &str) {
        self.mounts.release(id);
        let (queue, wake) = &*self.queue;
        queue.lock().unwrap().trim = true;
        wake.notify_one();
    }

    pub fn shutdown(&self) {
        let (mutex, wake) = &*self.queue;
        {
            let mut queue = mutex.lock().unwrap();
            queue.stopping = true;
            if let Some((_, token, _)) = &queue.active {
                token.cancel();
            }
            for job in queue.waiting.drain(..) {
                job.cancel.cancel();
                finish(job, Err(OptimizerError::Cancelled), &self.mounts);
            }
            wake.notify_one();
        }
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Jobs {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn work(cache: &Path, mounts: &Mounts, state: &(Mutex<Queue>, Condvar), pool: &rayon::ThreadPool) {
    let (mutex, wake) = state;
    if !mutex.lock().unwrap().stopping {
        sweep_partials(cache, SystemTime::now());
    }
    if !mutex.lock().unwrap().stopping {
        trim_cache(cache, mounts, CACHE_CAP);
    }
    loop {
        let job = {
            let queue = mutex.lock().unwrap();
            let mut queue = wake
                .wait_while(queue, |q| !q.stopping && q.waiting.is_empty() && !q.trim)
                .unwrap();
            if queue.stopping {
                break;
            }
            queue.trim = false;
            let job = queue.waiting.pop_front();
            queue.active = job.as_ref().map(|job| {
                (
                    job.id.clone(),
                    job.cancel.clone(),
                    job.replace_layer_id.clone(),
                )
            });
            job
        };
        if let Some(job) = job {
            let result = catch_unwind(AssertUnwindSafe(|| {
                pool.install(|| optimize(&job, cache, mounts))
            }))
            .unwrap_or_else(|_| {
                Err(OptimizerError::Encode(
                    "the optimizer stopped unexpectedly".into(),
                ))
            });
            let mut queue = mutex.lock().unwrap();
            finish(job, result, mounts);
            queue.active = None;
        }
        if !mutex.lock().unwrap().stopping {
            trim_cache(cache, mounts, CACHE_CAP);
        }
    }
}

fn finish(
    job: Job,
    result: optimizer_core::Result<(DesktopAssetHandle, OptimizeReport, &'static str)>,
    mounts: &Mounts,
) {
    let mut event = DesktopOptimizeComplete {
        job_id: job.id,
        replace_layer_id: job.replace_layer_id,
        ok: false,
        cancelled: job.cancel.is_cancelled(),
        error: None,
        mount: None,
        report: None,
    };
    match result {
        Ok((mount, mut report, relative)) if !event.cancelled => {
            // These names come from the file picker and the optimizer's fixed output entries.
            report.input.clone_from(&job.source.name);
            report.output = relative.into();
            event.ok = true;
            event.mount = Some(mount);
            event.report = Some(report);
        }
        Ok((mount, _, _)) => {
            if let Some(id) = mount.mount_id {
                mounts.release(&id);
            }
        }
        Err(OptimizerError::Cancelled) => event.cancelled = true,
        Err(error) if !event.cancelled => event.error = Some(error_label(&error)),
        Err(_) => {}
    }
    if let Err(mpsc::SendError(event)) = job.complete.send(event)
        && let Some(id) = event.mount.and_then(|mount| mount.mount_id)
    {
        mounts.release(&id);
    }
}

fn error_label(error: &OptimizerError) -> String {
    // Optimizer errors can contain filesystem paths. Keep those in the Rust process.
    match error {
        OptimizerError::Io { .. } => "Could not read or write the asset",
        OptimizerError::InvalidInput(_) => "The asset is malformed",
        OptimizerError::UnsupportedInput(_) => "The asset format or features are unsupported",
        OptimizerError::TooLarge(_) => "The asset exceeds the optimizer limits",
        OptimizerError::Cancelled => "Optimization was cancelled",
        OptimizerError::OutputExists(_) | OptimizerError::CommitFailed { .. } => {
            "Could not publish the optimized asset"
        }
        OptimizerError::Laz(_) | OptimizerError::Encode(_) => {
            "Could not encode the optimized asset"
        }
    }
    .into()
}

fn modified(path: &Path, metadata: &fs::Metadata) -> optimizer_core::Result<SystemTime> {
    metadata
        .modified()
        .map_err(|error| OptimizerError::io(path, error))
}

fn optimize(
    job: &Job,
    cache: &Path,
    mounts: &Mounts,
) -> optimizer_core::Result<(DesktopAssetHandle, OptimizeReport, &'static str)> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    job.cancel.check()?;
    let path = &job.source.path;
    let meta = fs::metadata(path).map_err(|error| OptimizerError::io(path, error))?;
    let mtime = modified(path, &meta)?;
    let mut hash = Sha256::new();
    let path_bytes = path.as_os_str().as_encoded_bytes();
    hash.update((path_bytes.len() as u64).to_le_bytes());
    hash.update(path_bytes);
    hash.update(meta.len().to_le_bytes());
    let modified_at = mtime.duration_since(UNIX_EPOCH);
    hash.update([u8::from(modified_at.is_err())]);
    let duration = modified_at.unwrap_or_else(|error| error.duration());
    hash.update(duration.as_nanos().to_le_bytes());
    hash.update(SCHEMA_VERSION.to_le_bytes());
    let key = cache.join(format!("{:x}", hash.finalize()));

    let now = UNIX_EPOCH.elapsed().unwrap_or_default().as_nanos() as u64;
    let previous = SEQUENCE
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |seq| {
            Some(now.max(seq + 1))
        })
        .unwrap();
    let seq = now.max(previous + 1);
    let version = key.join(format!("v{seq}"));
    let staging = PartialDir::new(&version, false)?;
    let job_id = job.id.clone();
    // The reporter owns its callback, so forward through a scoped channel sink.
    let source_id = random_id().map_err(|error| OptimizerError::io(cache, error))?;
    let progress = Arc::clone(&job.progress);
    let context = OptimizeContext {
        cancel: job.cancel.clone(),
        force: false,
        progress: ProgressReporter::new(
            job.pipeline,
            Arc::new(move |event: &OptimizeProgress| {
                progress(DesktopOptimizeProgress {
                    job_id: job_id.clone(),
                    progress: event.clone(),
                });
            }),
        ),
    };
    let (report, relative) = match job.pipeline {
        Pipeline::Copc => {
            let name = "optimized.copc.laz";
            let options = copc::CopcOptions {
                temp_dir: Some(key.clone()),
                ..Default::default()
            };
            (
                copc::convert(path, &staging.path().join(name), &options, &context)?,
                name,
            )
        }
        Pipeline::Sog => {
            let options = sog::SogOptions {
                mode: job.sog_mode,
                coarsen: sog::SogCoarsenMode::Merge,
                memory_budget_bytes: 2048 * 1024 * 1024,
                temp_dir: Some(key.clone()),
                ..Default::default()
            };
            if matches!(job.sog_mode, sog::SogMode::Bundle) {
                let name = "optimized.sog";
                (
                    sog::convert(path, &staging.path().join(name), &options, &context)?,
                    name,
                )
            } else {
                (
                    sog::convert(path, &staging.path().join("sog"), &options, &context)?,
                    "sog/lod-meta.json",
                )
            }
        }
        Pipeline::Tiles => (
            tiles::convert(
                path,
                &staging.path().join("tiles"),
                &tiles::TilesOptions::default(),
                &context,
            )?,
            "tiles/tileset.json",
        ),
    };
    let final_meta = fs::metadata(path).map_err(|error| OptimizerError::io(path, error))?;
    if final_meta.len() != meta.len() || modified(path, &final_meta)? != mtime {
        return Err(OptimizerError::InvalidInput(
            "asset changed during optimization".into(),
        ));
    }
    job.cancel.check()?;
    let header = inspect_header(&staging.path().join(relative))?;
    let version = staging.commit()?;
    let entry = version.join(relative);
    let mount = mounts
        .mount_cached(&entry, &version, job.source.session)
        .map_err(|error| OptimizerError::io(&entry, error))?;
    let handle = asset_handle(
        source_id,
        job.source.name.clone(),
        &header,
        Some(mount),
        true,
        false,
    );
    Ok((handle, report, relative))
}

fn directories(path: &Path) -> impl Iterator<Item = fs::DirEntry> + use<> {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_dir()))
}

fn hash_dirs(cache: &Path) -> impl Iterator<Item = fs::DirEntry> {
    directories(cache).filter(|entry| {
        let file_name = entry.file_name();
        let name = file_name.as_encoded_bytes();
        name.len() == 64 && name.iter().all(u8::is_ascii_hexdigit)
    })
}

fn sweep_partials(cache: &Path, now: SystemTime) {
    for key in hash_dirs(cache) {
        let mut removed_scratch = false;
        for entry in directories(&key.path()) {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let is_scratch = name.contains(".scratch-");
            if (is_scratch || name.contains(".partial-"))
                && entry
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .is_ok_and(|time| now.duration_since(time).is_ok_and(|age| age >= STALE_AGE))
            {
                if is_scratch {
                    // The OS reclaims the bucket files. Only remove empty scratch directories.
                    removed_scratch |= fs::remove_dir(entry.path()).is_ok();
                } else {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
        if removed_scratch {
            // The last version may already have been evicted while scratch was still present.
            let _ = fs::remove_dir(key.path());
        }
    }
}

fn trim_cache(cache: &Path, mounts: &Mounts, cap: u64) {
    let mut versions: Vec<_> = hash_dirs(cache)
        .flat_map(|key| directories(&key.path()))
        .filter_map(|entry| {
            let name = entry.file_name();
            let seq = name.to_str()?.strip_prefix('v')?;
            if seq.is_empty() || !seq.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            let path = entry.path();
            Some((
                fs::metadata(path.join(CACHE_ACCESS_MARKER))
                    .or_else(|_| entry.metadata())
                    .and_then(|meta| meta.modified())
                    .unwrap_or(UNIX_EPOCH),
                optimizer_core::output_size(&path),
                path,
            ))
        })
        .collect();
    let mut total: u64 = versions.iter().map(|(_, size, _)| size).sum();
    versions.sort_unstable();
    for (_, size, path) in versions {
        if total <= cap {
            break;
        }
        if mounts.evict_if_unmounted(&path).unwrap_or(false) {
            total -= size;
            if let Some(parent) = path.parent() {
                let _ = fs::remove_dir(parent);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::Server;

    #[test]
    fn rejects_ply_files_without_gaussian_properties() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("points.ply");
        fs::write(&path, b"ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nend_header\n\0\0\0\0").unwrap();
        let server = Server::start().unwrap();
        let mounts = server.mounts();
        let error = SourceRegistry::default()
            .register(&path, &mounts, mounts.session())
            .unwrap_err();
        assert_eq!(error, "PLY files must contain Gaussian splats");
    }

    #[test]
    fn preview_thresholds_match_the_viewer() {
        let mut header = AssetHeader {
            format: AssetFormat::Glb,
            size_bytes: 32 * MIB,
            vertex_count: None,
            point_count: None,
            splat_count: None,
            sh_bands: None,
        };
        assert_eq!(preview(&header), (true, false));
        header.size_bytes += 1;
        assert_eq!(preview(&header), (true, true));
        header.size_bytes = 128 * MIB;
        assert_eq!(preview(&header), (true, true));
        header.size_bytes += 1;
        assert_eq!(preview(&header), (false, true));
        header.format = AssetFormat::Ply;
        header.size_bytes = 500 * MIB;
        for (vertices, expected) in [
            (500_000, (true, false)),
            (500_001, (true, true)),
            (3_000_000, (true, true)),
            (3_000_001, (false, true)),
        ] {
            header.vertex_count = Some(vertices);
            assert_eq!(preview(&header), expected);
        }
        header.vertex_count = Some(10);
        header.size_bytes += 1;
        assert_eq!(preview(&header), (false, true));
        for kind in [AssetFormat::Las, AssetFormat::Laz] {
            header.format = kind;
            assert_eq!(preview(&header), (false, true));
        }
        for kind in [
            AssetFormat::Copc,
            AssetFormat::Tileset,
            AssetFormat::StreamedSog,
            AssetFormat::Sog,
        ] {
            header.format = kind;
            assert_eq!(preview(&header), (true, false));
        }
    }

    #[test]
    fn sweep_removes_stale_empty_scratch_and_preserves_nonempty_scratch() {
        let cache = tempfile::tempdir().unwrap();
        let empty_key = cache.path().join("a".repeat(64));
        let occupied_key = cache.path().join("b".repeat(64));
        let empty_scratch = empty_key.join("webviewer-opt.scratch-123-0");
        let occupied_scratch = occupied_key.join("webviewer-opt.scratch-123-1");
        fs::create_dir_all(&empty_scratch).unwrap();
        fs::create_dir_all(&occupied_scratch).unwrap();
        let bucket = occupied_scratch.join("0");
        fs::write(&bucket, b"point data").unwrap();

        let now = SystemTime::now();
        sweep_partials(cache.path(), now);
        assert!(empty_scratch.is_dir());

        sweep_partials(cache.path(), now + STALE_AGE + Duration::from_secs(1));
        assert!(!empty_key.exists());
        assert_eq!(fs::read(&bucket).unwrap(), b"point data");
    }

    #[test]
    fn cache_evicts_the_least_recent_unmounted_version() {
        let scratch = tempfile::tempdir().unwrap();
        let cache = fs::canonicalize(scratch.path()).unwrap();
        let key = cache.join("a".repeat(64));
        let oldest = key.join("v1");
        let newest = key.join("v2");
        let times = [86_400, 2 * 86_400];
        for (version, age) in [(&oldest, times[0]), (&newest, times[1])] {
            fs::create_dir_all(version).unwrap();
            fs::write(version.join("file.glb"), [0u8; 16]).unwrap();
            fs::File::create(version.join(CACHE_ACCESS_MARKER))
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(age))
                .unwrap();
        }
        let server = Server::start().unwrap();
        let mounts = server.mounts();
        let pinned = mounts
            .mount_cached(&oldest.join("file.glb"), &oldest, mounts.session())
            .unwrap();
        trim_cache(&cache, &mounts, 16);
        assert!(oldest.exists());
        assert!(!newest.exists());
        mounts.release(&pinned.mount_id);
        trim_cache(&cache, &mounts, 0);
        assert!(!oldest.exists());
    }

    #[test]
    fn jobs_are_queued_cancelled_and_published_with_optimizer_payloads() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("City.glb");
        fs::write(
            &path,
            include_bytes!(
                "../../../../../../packages/core/test/fixtures/phase2b/sources/city.glb"
            ),
        )
        .unwrap();
        let mut server = Server::start().unwrap();
        let jobs = Jobs::start(scratch.path(), server.mounts()).unwrap();
        let source = jobs.register(&path).unwrap();
        assert!(source.can_preview_directly && !source.needs_optimization);
        assert!(
            jobs.enqueue(path.to_str().unwrap(), None, None, |_| {})
                .is_err()
        );

        let (pause, paused) = mpsc::sync_channel(0);
        let (resume, resumed) = mpsc::sync_channel(0);
        let gate = Mutex::new(Some(resumed));
        let (active, completion) = jobs
            .enqueue(&source.source_id, None, Some("layer".into()), move |_| {
                if let Some(resumed) = gate.lock().unwrap().take() {
                    let _ = pause.send(());
                    let _ = resumed.recv_timeout(Duration::from_secs(5));
                }
            })
            .unwrap();
        paused.recv_timeout(Duration::from_secs(5)).unwrap();
        let (queued, cancelled) = jobs
            .enqueue(&source.source_id, None, Some("other-layer".into()), |_| {})
            .unwrap();
        assert!(
            jobs.enqueue(&source.source_id, None, Some("layer".into()), |_| {})
                .is_err()
        );
        jobs.cancel(&queued.job_id);
        jobs.cancel(&active.job_id);
        resume.send(()).unwrap();
        assert!(
            completion
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .cancelled
        );
        assert!(
            cancelled
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .cancelled
        );

        let (progress_tx, progress_rx) = mpsc::channel();
        let (job, complete) = jobs
            .enqueue(
                &source.source_id,
                None,
                Some("layer".into()),
                move |event| {
                    progress_tx.send(event).unwrap();
                },
            )
            .unwrap();
        let complete = complete.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(complete.ok, "{complete:?}");
        assert_eq!(complete.job_id, job.job_id);
        let payload = serde_json::to_value(&complete).unwrap();
        assert_eq!(payload["replaceLayerId"], "layer");
        assert_eq!(payload["report"]["type"], "report");
        assert_eq!(payload["report"]["pipeline"], "tiles");
        assert_eq!(payload["report"]["input"], "City.glb");
        assert_eq!(payload["report"]["output"], "tiles/tileset.json");
        let progress: Vec<_> = progress_rx.try_iter().collect();
        assert!(!progress.is_empty());
        for event in progress {
            let mut body = serde_json::to_value(&event).unwrap();
            assert_eq!(
                body.as_object_mut().unwrap().remove("jobId").unwrap(),
                job.job_id
            );
            assert_eq!(body, serde_json::to_value(event.progress).unwrap());
        }
        let cache = scratch.path().join("optimized");
        let keys: Vec<_> = hash_dirs(&cache).collect();
        assert_eq!(keys.len(), 1);
        let versions: Vec<_> = directories(&keys[0].path()).collect();
        assert_eq!(versions.len(), 1);
        assert!(versions[0].path().join("tiles/tileset.json").is_file());
        assert_eq!(fs::read_dir(scratch.path()).unwrap().count(), 2);
        jobs.release_mount(complete.mount.unwrap().mount_id.as_deref().unwrap());
        jobs.release_mount(source.mount_id.as_deref().unwrap());
        jobs.shutdown();
        server.shutdown();
    }
}
