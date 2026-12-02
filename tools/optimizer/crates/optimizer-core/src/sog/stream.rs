use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::sync::Mutex;
use std::time::Instant;

use serde::{Serialize, Serializer, ser::SerializeMap};

use crate::{PROGRESS_INTERVAL, atomic::ScratchDir};

#[cfg(test)]
mod tests;

use super::legacy::LegacySamples;
use super::memory::{MAX_LEAF_CAPACITY, SogMemoryPlan, record_bytes};
use super::merge::{self, Bounds, EMPTY_BOUNDS, Summary, extend_bounds, extent, leaf_mass};
use super::ply::PlyFile;
use super::spill::{self, Bucket, Codec};
use super::{
    CANCEL_STRIDE, MAX_LOD_DEPTH, MAX_LOD_NODES, OptimizeContext, OptimizerError, Result, SogCoarsenMode, SogOptions, Splats,
    Stage, build_legacy_tree, encode_sog, scale_boost, too_many_nodes,
};

#[derive(Serialize)]
struct Range {
    file: usize,
    offset: usize,
    count: usize,
}

struct Lod {
    level: usize,
    range: Range,
}

impl Serialize for Lod {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry(&self.level, &self.range)?;
        map.end()
    }
}

#[derive(Serialize)]
struct Bound {
    min: [f64; 3],
    max: [f64; 3],
}

#[derive(Serialize)]
struct Node {
    bound: Bound,
    level: usize,
    lods: Lod,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<Node>,
}

impl Node {
    fn pad_decoded_bounds(&mut self, means: &[Bounds]) {
        let (min, max) = means[self.lods.range.file];
        for axis in 0..3 {
            if min[axis] != max[axis] {
                let max_abs = self.bound.min[axis].abs().max(self.bound.max[axis].abs());
                let pad = world_half_step(min[axis], max[axis], max_abs) + max_abs / 16_777_216.0 + 1e-6;
                self.bound.min[axis] -= pad;
                self.bound.max[axis] += pad;
            }
        }
        let mut bounds = (self.bound.min, self.bound.max);
        for child in &mut self.children {
            child.pad_decoded_bounds(means);
            extend_bounds(&mut bounds, (child.bound.min, child.bound.max));
        }
        (self.bound.min, self.bound.max) = bounds;
    }
}

fn world_half_step(log_min: f64, log_max: f64, max_abs: f64) -> f64 {
    (1.0 + max_abs) * (0.5 * (log_max - log_min) / 65535.0).exp_m1()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Manifest {
    version: usize,
    pub lod_levels: usize,
    hierarchical: bool,
    pub filenames: Vec<String>,
    tree: Node,
}

pub(super) struct Output {
    pub manifest: Manifest,
    pub nodes: usize,
    pub max_depth: usize,
    pub lod_splats: u64,
    #[cfg(test)]
    pub spilled_summaries: bool,
}

struct Chunk {
    file: usize,
    points: Vec<Splats>,
    count: usize,
    positions: Bounds,
    max_node_extent: f64,
    min_node_extent: f64,
}

type Schedule<'a> = dyn FnMut(String, Vec<Splats>, usize) -> Result<()> + 'a;

struct Packer<'a> {
    open: BTreeMap<usize, Chunk>,
    per_level: BTreeMap<usize, usize>,
    names: Vec<String>,
    means: Vec<Bounds>,
    bytes: u64,
    schedule: &'a mut Schedule<'a>,
    plan: &'a SogMemoryPlan,
    min_node_splats: usize,
}

impl Packer<'_> {
    fn add(&mut self, level: usize, splats: &Splats, positions: Bounds, bound: Bounds) -> Result<Range> {
        let count = splats.len();
        let bytes = record_bytes(splats.coefficients) * count as u64;
        if count > self.plan.max_file_splats || bytes > self.plan.packer_budget {
            return Err(OptimizerError::TooLarge(format!(
                "LOD node with {count} splats exceeds the chunk or packer limit; increase --max-file-splats or reduce --min-node-splats"
            )));
        }
        let incoming_extent = extent(bound);
        if self.open.get(&level).is_some_and(|chunk| {
            let mut combined = chunk.positions;
            extend_bounds(&mut combined, positions);
            let min_extent = chunk.min_node_extent.min(incoming_extent);
            chunk.count + count > self.plan.max_file_splats
                || (chunk.count >= self.min_node_splats
                    && extent(combined) > 4.0 * chunk.max_node_extent.max(incoming_extent).max(1e-4))
                || (0..3).any(|axis| {
                    let (min, max) = (combined.0[axis], combined.1[axis]);
                    let max_abs = min.abs().max(max.abs());
                    let tolerance = (min_extent * 0.005).max(max_abs / 1_048_576.0).max(1e-4);
                    world_half_step(super::signed_log(min), super::signed_log(max), max_abs) > tolerance
                })
        }) {
            self.flush_level(level)?;
        }
        while self.bytes + bytes > self.plan.packer_budget {
            self.flush_largest()?;
        }
        let chunk = self.open.entry(level).or_insert_with(|| {
            let index = self.per_level.entry(level).or_default();
            let file = self.names.len();
            let name = format!("lod{level}_{index}");
            *index += 1;
            self.names.push(name);
            self.means.push(EMPTY_BOUNDS);
            Chunk {
                file,
                points: Vec::new(),
                count: 0,
                positions: EMPTY_BOUNDS,
                max_node_extent: 0.0,
                min_node_extent: f64::INFINITY,
            }
        });
        let range = Range { file: chunk.file, offset: chunk.count, count };
        chunk.count += count;
        self.bytes += bytes;
        extend_bounds(&mut chunk.positions, positions);
        chunk.max_node_extent = chunk.max_node_extent.max(incoming_extent);
        chunk.min_node_extent = chunk.min_node_extent.min(incoming_extent);
        chunk.points.push(splats.clone());
        Ok(range)
    }

    fn flush_largest(&mut self) -> Result<()> {
        let level = self
            .open
            .iter()
            .max_by_key(|&(level, chunk)| (chunk.count, std::cmp::Reverse(level)))
            .map(|(&level, _)| level)
            .expect("an open chunk to flush");
        self.flush_level(level)
    }

    fn flush_level(&mut self, level: usize) -> Result<()> {
        let Chunk { file, count, points, positions, .. } = self.open.remove(&level).unwrap();
        self.bytes -= record_bytes(points[0].coefficients) * count as u64;
        self.means[file] = (positions.0.map(super::signed_log), positions.1.map(super::signed_log));
        (self.schedule)(self.names[file].clone(), points, count)
    }
}

#[derive(Default)]
struct EncodeProgress {
    written: u64,
    total: u64,
    last_report: Option<Instant>,
}

impl EncodeProgress {
    fn wrote_chunk(&mut self, ctx: &OptimizeContext) {
        self.written += 1;
        if self.written != self.total && self.last_report.is_none_or(|last| last.elapsed() >= PROGRESS_INTERVAL) {
            self.last_report = Some(Instant::now());
            // The total is unknown until every node has been assigned to a chunk.
            ctx.progress.report(Stage::Encode, self.written, self.total);
        }
    }
}

#[cfg(not(target_os = "wasi"))]
#[derive(Default)]
struct EncodeState {
    pending: usize,
    error: Option<OptimizerError>,
}

#[cfg(not(target_os = "wasi"))]
struct EncodeQueue<'a> {
    slots: usize,
    state: Mutex<EncodeState>,
    ctx: &'a OptimizeContext,
}

#[cfg(not(target_os = "wasi"))]
struct EncodeSlot<'a>(&'a Mutex<EncodeState>);

#[cfg(not(target_os = "wasi"))]
impl EncodeSlot<'_> {
    fn report(&self, result: Result<()>) {
        if let Err(error) = result {
            self.0.lock().unwrap().error.get_or_insert(error);
        }
    }
}

#[cfg(not(target_os = "wasi"))]
impl Drop for EncodeSlot<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().pending -= 1;
    }
}

#[cfg(not(target_os = "wasi"))]
impl EncodeQueue<'_> {
    fn acquire(&self) -> Result<EncodeSlot<'_>> {
        loop {
            self.ctx.cancel.check()?;
            {
                let mut state = self.state.lock().unwrap();
                if let Some(error) = state.error.take() {
                    return Err(error);
                }
                if state.pending < self.slots {
                    state.pending += 1;
                    return Ok(EncodeSlot(&self.state));
                }
            }
            // Running queued work here also makes progress inside a one-thread
            // Rayon pool, where blocking on an OS semaphore would deadlock.
            if !matches!(rayon::yield_now(), Some(rayon::Yield::Executed)) {
                std::thread::yield_now();
            }
        }
    }
}

enum Saved {
    Ram(Summary, u64),
    Disk { start: u64, count: usize },
}

struct Summaries<'a> {
    scratch: &'a ScratchDir,
    codec: Codec,
    budget: u64,
    bytes: u64,
    spool: Option<File>,
    end: u64,
}

impl Summaries<'_> {
    fn save(&mut self, summary: Summary, cancel: &super::CancelToken) -> Result<Saved> {
        let count = summary.splats.len();
        let stride = self.codec.stride(true);
        let bytes = count as u64 * stride as u64;
        if self.bytes + bytes <= self.budget {
            self.bytes += bytes;
            return Ok(Saved::Ram(summary, bytes));
        }
        if self.spool.is_none() {
            self.spool = Some(self.scratch.file(0)?);
        }
        let file = self.spool.as_mut().unwrap();
        let start = self.end;
        file.seek(SeekFrom::Start(start)).map_err(|e| self.scratch.error(e))?;
        let mut writer = BufWriter::new(file);
        let mut record = [0.0; super::ply::MAX_FIELDS];
        let mut bytes = [0; super::spill::MAX_RECORD_BYTES];
        for i in 0..count {
            if i % CANCEL_STRIDE == 0 {
                cancel.check()?;
            }
            summary.splats.record(i, &mut record);
            let mass = Some(summary.mass[i]);
            writer.write_all(self.codec.pack(&record, mass, &mut bytes)).map_err(|e| self.scratch.error(e))?;
        }
        writer.flush().map_err(|e| self.scratch.error(e))?;
        self.end += count as u64 * stride as u64;
        Ok(Saved::Disk { start, count })
    }

    fn append(&mut self, saved: Saved, into: &mut Summary, cancel: &super::CancelToken) -> Result<()> {
        match saved {
            Saved::Ram(summary, bytes) => {
                self.bytes -= bytes;
                into.splats.extend(summary.splats);
                into.mass.extend(summary.mass);
            }
            Saved::Disk { start, count } => {
                let file = self.spool.as_mut().expect("spilled summaries have a spool");
                file.seek(SeekFrom::Start(start)).map_err(|e| self.scratch.error(e))?;
                let mut reader = BufReader::new(file);
                let mut record = [0.0; super::ply::MAX_FIELDS];
                let mut bytes = [0; super::spill::MAX_RECORD_BYTES];
                let bytes = &mut bytes[..self.codec.stride(true)];
                for i in 0..count {
                    if i % CANCEL_STRIDE == 0 {
                        cancel.check()?;
                    }
                    reader.read_exact(bytes).map_err(|e| self.scratch.error(e))?;
                    let mass = self.codec.unpack(bytes, &mut record);
                    into.splats.push_record(&record);
                    into.mass.push(mass);
                }
            }
        }
        Ok(())
    }

    fn rewind(&mut self, checkpoint: u64) -> Result<()> {
        if checkpoint < self.end {
            self.spool.as_mut().unwrap().set_len(checkpoint).map_err(|e| self.scratch.error(e))?;
            self.end = checkpoint;
        }
        Ok(())
    }
}

enum CoarseData {
    Merge(Saved),
    Subsample(Bounds),
}

struct Built {
    node: Node,
    coarse: CoarseData,
    leaves: u64,
}

struct Builder<'a, 'pack> {
    packer: Packer<'pack>,
    summaries: Summaries<'a>,
    options: &'a SogOptions,
    legacy: Option<LegacySamples<'a>>,
    plan: &'a SogMemoryPlan,
    limits: Limits,
    ctx: &'a OptimizeContext,
    coefficients: usize,
    bucket_cap: u64,
    processed_leaves: u64,
    total_leaves: u64,
    last_simplify_report: Option<Instant>,
}

#[derive(Default)]
struct Limits {
    nodes: usize,
    max_depth: usize,
    lod_splats: u64,
}

impl Limits {
    fn enter(&mut self, depth: usize, ctx: &OptimizeContext) -> Result<()> {
        ctx.cancel.check()?;
        if self.nodes == MAX_LOD_NODES {
            return Err(too_many_nodes());
        }
        if depth >= MAX_LOD_DEPTH {
            return Err(OptimizerError::TooLarge(format!("Streamed SOG tree cannot fit within depth {}", MAX_LOD_DEPTH - 1)));
        }
        self.nodes += 1;
        self.max_depth = self.max_depth.max(depth);
        Ok(())
    }
}

impl Builder<'_, '_> {
    fn leaf_capacity(&self) -> usize {
        self.plan.leaf_capacity
    }

    fn build_points(&mut self, splats: &Splats, points: Vec<u32>, depth: usize) -> Result<Built> {
        self.limits.enter(depth, self.ctx)?;
        if points.len() <= self.leaf_capacity() {
            let mut summary = Summary::with_capacity(self.coefficients, points.len());
            for i in points {
                let i = i as usize;
                summary.splats.push_from(splats, i, 0.0);
                summary.mass.push(leaf_mass(splats.scale[i], splats.opacity[i]));
            }
            let leaves = summary.splats.len() as u64;
            return self.emit(summary, Vec::new(), leaves);
        }
        if depth + 1 >= MAX_LOD_DEPTH {
            return Err(OptimizerError::TooLarge("Streamed SOG leaf exceeds its capacity at the depth limit".into()));
        }
        let groups = super::split_indices(splats, points);
        let checkpoint = self.summaries.end;
        let mut children = Vec::with_capacity(groups.len());
        for group in groups {
            children.push(self.build_points(splats, group, depth + 1)?);
        }
        self.join(children, checkpoint)
    }

    fn build_resident(&mut self, splats: &Splats, depth: usize) -> Result<Built> {
        if self.options.coarsen == SogCoarsenMode::Merge {
            return self.build_points(splats, (0..splats.len() as u32).collect(), depth);
        }
        let bounds = if let Some(legacy) = &mut self.legacy { legacy.append(splats, &self.ctx.cancel)? } else { EMPTY_BOUNDS };
        let tree = build_legacy_tree(
            splats,
            self.leaf_capacity(),
            self.plan.max_file_splats.min(MAX_LEAF_CAPACITY),
            depth,
            &mut self.limits.nodes,
            self.ctx,
        )?;
        let node = self.emit_legacy(splats, &tree, 0)?;
        Ok(Built { node, coarse: CoarseData::Subsample(bounds), leaves: splats.len() as u64 })
    }

    fn emit_legacy(&mut self, splats: &Splats, tree: &[super::LodNode], id: usize) -> Result<Node> {
        self.ctx.cancel.check()?;
        let src = &tree[id];
        self.limits.max_depth = self.limits.max_depth.max(src.depth);
        let children = src.children.iter().map(|&child| self.emit_legacy(splats, tree, child)).collect::<Result<_>>()?;
        let mut content = Splats::with_capacity(self.coefficients, src.content.len());
        for &(i, boost) in &src.content {
            content.push_from(splats, i as usize, boost);
        }
        self.pack(&content, children)
    }

    fn build_bucket(&mut self, mut bucket: Bucket, depth: usize, pending: usize) -> Result<Built> {
        self.ctx.cancel.check()?;
        let scratch = self.summaries.scratch;
        let codec = self.summaries.codec;
        if bucket.count <= self.bucket_cap {
            let mut splats = Splats::with_capacity(self.coefficients, bucket.count as usize);
            let mut record = [0.0; super::ply::MAX_FIELDS];
            bucket.scan(codec, scratch, &self.ctx.cancel, |_, bytes| {
                codec.unpack(bytes, &mut record);
                splats.push_record(&record);
                Ok(())
            })?;
            drop(bucket);
            return self.build_resident(&splats, depth);
        }
        self.limits.enter(depth, self.ctx)?;
        if depth + 1 >= MAX_LOD_DEPTH {
            return Err(OptimizerError::TooLarge("spill bucket exceeds its RAM cap at the depth limit".into()));
        }
        let parts = bucket.split(codec, scratch, &self.ctx.cancel, pending + 8 <= 126)?;
        let checkpoint = self.summaries.end;
        let mut children = Vec::with_capacity(parts.len());
        let mut parts = parts.into_iter();
        while let Some(part) = parts.next() {
            children.push(self.build_bucket(part, depth + 1, pending + parts.len())?);
        }
        self.join(children, checkpoint)
    }

    fn build_morton(
        &mut self,
        buckets: &mut std::vec::IntoIter<(usize, Bucket)>,
        ids: &[usize],
        remaining: usize,
        depth: usize,
    ) -> Result<Built> {
        if remaining == 0 {
            let (_, bucket) = buckets.next().expect("nonempty Morton bucket");
            return self.build_bucket(bucket, depth, buckets.len());
        }
        let shift = 3 * (remaining - 1);
        if ids[0] >> shift == ids[ids.len() - 1] >> shift {
            return self.build_morton(buckets, ids, remaining - 1, depth);
        }
        self.limits.enter(depth, self.ctx)?;
        let checkpoint = self.summaries.end;
        let mut children = Vec::new();
        for group in ids.chunk_by(|a, b| a >> shift == b >> shift) {
            children.push(self.build_morton(buckets, group, remaining - 1, depth + 1)?);
        }
        self.join(children, checkpoint)
    }

    fn join(&mut self, children: Vec<Built>, checkpoint: u64) -> Result<Built> {
        let count: usize = children.iter().map(|c| c.node.lods.range.count).sum();
        let leaves = children.iter().map(|c| c.leaves).sum();
        let mut nodes = Vec::with_capacity(children.len());
        let target = (count / 4).clamp(1, self.leaf_capacity());
        if let Some(legacy) = &mut self.legacy {
            let mut bounds = EMPTY_BOUNDS;
            for child in children {
                let CoarseData::Subsample(child_bounds) = child.coarse else { unreachable!("subsample builder") };
                extend_bounds(&mut bounds, child_bounds);
                nodes.push(child.node);
            }
            let mut content = legacy.select(bounds, leaves, target, self.coefficients, &self.ctx.cancel)?;
            let boost = scale_boost(leaves as usize, target);
            for scale in &mut content.scale {
                *scale = scale.map(|s| s + boost);
            }
            let node = self.pack(&content, nodes)?;
            Ok(Built { node, coarse: CoarseData::Subsample(bounds), leaves })
        } else {
            let mut source = Summary::with_capacity(self.coefficients, count);
            for child in children {
                let CoarseData::Merge(summary) = child.coarse else { unreachable!("merge builder") };
                self.summaries.append(summary, &mut source, &self.ctx.cancel)?;
                nodes.push(child.node);
            }
            self.summaries.rewind(checkpoint)?;
            let summary = merge::coarsen(&source, target, &self.ctx.cancel)?;
            drop(source);
            self.emit(summary, nodes, leaves)
        }
    }

    fn pack(&mut self, splats: &Splats, children: Vec<Node>) -> Result<Node> {
        let level = children.iter().map(|n| n.level + 1).max().unwrap_or(0);
        let mut bounds = EMPTY_BOUNDS;
        let mut positions = EMPTY_BOUNDS;
        for (i, position) in splats.position.iter().enumerate() {
            let p = position.map(f64::from);
            extend_bounds(&mut positions, (p, p));
            extend_bounds(&mut bounds, merge::splat_bounds(splats, i, 0.0));
        }
        for child in &children {
            extend_bounds(&mut bounds, (child.bound.min, child.bound.max));
        }
        let range = self.packer.add(level, splats, positions, bounds)?;
        self.limits.lod_splats += range.count as u64;
        if children.is_empty() {
            self.processed_leaves += range.count as u64;
            if self.processed_leaves < self.total_leaves
                && self.last_simplify_report.is_none_or(|last| last.elapsed() >= PROGRESS_INTERVAL)
            {
                self.last_simplify_report = Some(Instant::now());
                self.ctx.progress.report(Stage::Simplify, self.processed_leaves, self.total_leaves);
            }
        }
        Ok(Node { bound: Bound { min: bounds.0, max: bounds.1 }, level, lods: Lod { level, range }, children })
    }

    fn emit(&mut self, summary: Summary, children: Vec<Node>, leaves: u64) -> Result<Built> {
        let node = self.pack(&summary.splats, children)?;
        let summary = self.summaries.save(summary, &self.ctx.cancel)?;
        Ok(Built { node, coarse: CoarseData::Merge(summary), leaves })
    }
}

pub(super) enum Source<'a> {
    Resident(&'a Splats),
    File(&'a mut PlyFile, spill::Survey),
}

pub(super) fn encode(
    source: Source<'_>,
    options: &SogOptions,
    plan: &SogMemoryPlan,
    scratch: &ScratchDir,
    ctx: &OptimizeContext,
    write: impl Fn(String, Vec<u8>) -> Result<()> + Sync,
) -> Result<Output> {
    let progress = Mutex::new(EncodeProgress::default());
    let encode_chunk = |name: &str, points: Vec<Splats>, count: usize| -> Result<()> {
        ctx.cancel.check()?;
        let mut points = points.into_iter();
        let first = points.next().expect("a chunk has at least one node");
        let chunk = if points.len() == 0 {
            first
        } else {
            let mut chunk = Splats::with_capacity(first.coefficients, count);
            chunk.extend(first);
            for node in points {
                chunk.extend(node);
            }
            chunk
        };
        let files = encode_sog(&chunk, plan.sh_palette, &ctx.cancel)?;
        drop(chunk);
        for (file, bytes) in files.files {
            ctx.cancel.check()?;
            write(format!("{name}/{file}"), bytes)?;
        }
        progress.lock().unwrap_or_else(|poison| poison.into_inner()).wrote_chunk(ctx);
        Ok(())
    };

    #[cfg(not(target_os = "wasi"))]
    let output = {
        let queue = EncodeQueue { slots: plan.encode_slots, state: Mutex::default(), ctx };
        let result = rayon::scope(|scope| {
            let mut schedule = |name: String, points: Vec<Splats>, count: usize| {
                let slot = queue.acquire()?;
                let encode_chunk = &encode_chunk;
                scope.spawn(move |_| slot.report(encode_chunk(&name, points, count)));
                Ok(())
            };
            build(source, options, plan, scratch, ctx, &progress, &mut schedule)
        })?;
        if let Some(error) = queue.state.into_inner().unwrap().error {
            return Err(error);
        }
        result
    };

    #[cfg(target_os = "wasi")]
    let output = if options.external_encoders > 0 {
        use std::{fs, path::Path};
        let jobs = scratch.path().join("jobs");
        fs::create_dir(&jobs).map_err(|error| OptimizerError::io(&jobs, error))?;
        let control_path = Path::new("/job/.encoder-control");
        let mut control = File::create(control_path).map_err(|error| OptimizerError::io(control_path, error))?;
        let mut seq = 0usize;
        let mut schedule = |name: String, points: Vec<Splats>, count: usize| {
            ctx.cancel.check()?;
            let path = jobs.join(format!("{seq}.bin"));
            seq += 1;
            super::chunk_job::write_job(&path, &name, plan.sh_palette, &points, count)?;
            drop(points);
            control
                .write_all(format!("{}\t{name}\n", path.display()).as_bytes())
                .map_err(|error| OptimizerError::io(control_path, error))?;
            progress.lock().unwrap().wrote_chunk(ctx);
            Ok(())
        };
        debug_assert_eq!(plan.encode_slots, options.external_encoders);
        let result = build(source, options, plan, scratch, ctx, &progress, &mut schedule)?;
        // The independent coordinator acknowledges completion only after each
        // encoder has closed its output handles and removed the job descriptor.
        control.write_all(b"drain\n").map_err(|error| OptimizerError::io(control_path, error))?;
        result
    } else {
        build(source, options, plan, scratch, ctx, &progress, &mut |name, points, count| encode_chunk(&name, points, count))?
    };

    ctx.cancel.check()?;
    let files = output.manifest.filenames.len() as u64;
    ctx.progress.report(Stage::Encode, files, files);
    Ok(output)
}

fn build(
    source: Source<'_>,
    options: &SogOptions,
    plan: &SogMemoryPlan,
    scratch: &ScratchDir,
    ctx: &OptimizeContext,
    encode_progress: &Mutex<EncodeProgress>,
    schedule: &mut dyn FnMut(String, Vec<Splats>, usize) -> Result<()>,
) -> Result<Output> {
    let (coefficients, total_leaves) = match &source {
        Source::Resident(splats) => (splats.coefficients, splats.len() as u64),
        Source::File(ply, survey) => (ply.layout.coefficients, survey.count()),
    };
    let merge = options.coarsen == SogCoarsenMode::Merge;
    let bucket_cap = plan.bucket_ram_cap.min(u32::MAX.into());
    let bucket_cap = options.bucket_cap_override.map_or(bucket_cap, |cap| bucket_cap.min(cap.max(1)));
    let mut builder = Builder {
        packer: Packer {
            open: BTreeMap::new(),
            per_level: BTreeMap::new(),
            names: Vec::new(),
            means: Vec::new(),
            bytes: 0,
            schedule,
            plan,
            min_node_splats: options.min_node_splats.max(1),
        },
        summaries: Summaries {
            scratch,
            codec: Codec::new(coefficients),
            budget: plan.summary_budget,
            bytes: 0,
            spool: None,
            end: 0,
        },
        options,
        legacy: None,
        plan,
        limits: Limits::default(),
        ctx,
        coefficients,
        bucket_cap,
        processed_leaves: 0,
        total_leaves,
        last_simplify_report: None,
    };
    let mut built = match source {
        Source::Resident(splats) => {
            ctx.progress.report(Stage::Index, 1, 1);
            ctx.progress.report(Stage::Simplify, 0, total_leaves);
            builder.build_resident(splats, 0)?
        }
        Source::File(ply, survey) => {
            if !merge {
                builder.legacy = Some(LegacySamples::new(scratch, Codec::new(coefficients))?);
            }
            let spill::MortonBuckets { depth, buckets } = spill::partition(ply, survey, bucket_cap, scratch, ctx)?;
            ctx.progress.report(Stage::Simplify, 0, total_leaves);
            let ids: Vec<usize> = buckets.iter().map(|(id, _)| *id).collect();
            builder.build_morton(&mut buckets.into_iter(), &ids, depth, 0)?
        }
    };
    ctx.progress.report(Stage::Simplify, builder.processed_leaves, total_leaves);
    encode_progress.lock().unwrap().total = builder.packer.names.len() as u64;
    while let Some((&level, _)) = builder.packer.open.first_key_value() {
        builder.packer.flush_level(level)?;
    }
    built.node.pad_decoded_bounds(&builder.packer.means);
    let manifest = Manifest {
        version: 1,
        lod_levels: built.node.level + 1,
        hierarchical: true,
        filenames: builder.packer.names.iter().map(|name| format!("{name}/meta.json")).collect(),
        tree: built.node,
    };
    Ok(Output {
        manifest,
        nodes: builder.limits.nodes,
        max_depth: builder.limits.max_depth,
        lod_splats: builder.limits.lod_splats,
        #[cfg(test)]
        spilled_summaries: builder.summaries.spool.is_some(),
    })
}
