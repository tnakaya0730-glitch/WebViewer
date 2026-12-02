//! Pure-Rust WebViewer optimization pipelines.
//!
//! * [`copc`]: LAS/LAZ to COPC 1.0 (`.copc.laz`).
//! * [`sog`]: 3D Gaussian splat PLY to SOG v2 (`.sog`) or Streamed SOG (`lod-meta.json`).
//! * [`tiles`]: GLB to 3D Tiles 1.1 (`tileset.json` + GLB tiles).
//!
//! Every entry point takes an [`OptimizeContext`] carrying a [`CancelToken`] and a
//! [`ProgressReporter`]; all types are `Send + Sync` so a desktop shell can drive them
//! from a worker thread.

#![forbid(unsafe_code)]

pub mod atomic;
#[cfg(feature = "copc")]
pub mod copc;
pub mod error;
pub mod inspect;
#[cfg(feature = "sog")]
pub mod sog;
#[cfg(feature = "tiles")]
pub mod tiles;
pub mod zip_store;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

pub use error::{OptimizerError, Result};
pub use inspect::{AssetFormat, AssetHeader, inspect_header};

/// Schema version of the progress and report JSON documents.
pub const SCHEMA_VERSION: u32 = 1;

/// Shared cancellation flag, checked per octree node, chunk and tile.
#[derive(Clone, Debug, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// Creates a token that is not cancelled.
    pub fn new() -> Self {
        Self::default()
    }

    /// Wraps an existing flag (for example one set by a signal handler).
    pub fn from_flag(flag: Arc<AtomicBool>) -> Self {
        Self(flag)
    }

    /// Requests cancellation.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// Returns true once cancellation was requested.
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    /// Returns `Err(Cancelled)` once cancellation was requested.
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(OptimizerError::Cancelled) } else { Ok(()) }
    }
}

/// The pipeline a progress event or report belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Pipeline {
    Copc,
    Sog,
    Tiles,
}

/// Fixed set of progress stages.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Read,
    Normalize,
    Index,
    Simplify,
    Encode,
    Write,
    Finalize,
    Done,
}

/// One NDJSON progress event (`{"type":"progress","schemaVersion":1,...}`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptimizeProgress {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub schema_version: u32,
    pub pipeline: Pipeline,
    pub stage: Stage,
    pub done: u64,
    pub total: u64,
    pub fraction: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Receives throttled progress events. Implementations must be thread safe.
pub trait ProgressSink: Send + Sync {
    fn progress(&self, event: &OptimizeProgress);
}

impl<F: Fn(&OptimizeProgress) + Send + Sync> ProgressSink for F {
    fn progress(&self, event: &OptimizeProgress) {
        self(event)
    }
}

/// Minimum interval between two forwarded events of the same stage (10 Hz).
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Throttles progress to at most 10 Hz; stage changes and completed stages always pass.
pub struct ProgressReporter {
    sink: Option<Arc<dyn ProgressSink>>,
    pipeline: Pipeline,
    last: Mutex<Option<(Stage, Instant)>>,
}

impl ProgressReporter {
    /// A reporter that drops every event.
    pub fn silent(pipeline: Pipeline) -> Self {
        Self { sink: None, pipeline, last: Mutex::new(None) }
    }

    /// A reporter forwarding to `sink`.
    pub fn new(pipeline: Pipeline, sink: Arc<dyn ProgressSink>) -> Self {
        Self { sink: Some(sink), pipeline, last: Mutex::new(None) }
    }

    /// Reports `done / total` for `stage`, subject to throttling.
    pub fn report(&self, stage: Stage, done: u64, total: u64) {
        self.report_message(stage, done, total, None);
    }

    /// Reports with an optional human readable message.
    pub fn report_message(&self, stage: Stage, done: u64, total: u64, message: Option<String>) {
        let Some(sink) = &self.sink else { return };
        let now = Instant::now();
        {
            let mut last = self.last.lock().unwrap_or_else(|poison| poison.into_inner());
            let complete = total > 0 && done >= total;
            if let Some((previous, at)) = *last
                && previous == stage
                && !complete
                && now.duration_since(at) < PROGRESS_INTERVAL
            {
                return;
            }
            *last = Some((stage, now));
        }
        let fraction = if total == 0 { 0.0 } else { (done as f64 / total as f64).clamp(0.0, 1.0) };
        sink.progress(&OptimizeProgress {
            kind: "progress",
            schema_version: SCHEMA_VERSION,
            pipeline: self.pipeline,
            stage,
            done,
            total,
            fraction,
            message,
        });
    }
}

/// Options shared by every pipeline invocation.
pub struct OptimizeContext {
    pub cancel: CancelToken,
    pub progress: ProgressReporter,
    /// Replace existing outputs instead of failing with [`OptimizerError::OutputExists`].
    pub force: bool,
}

impl OptimizeContext {
    /// A silent, non-forcing context with a fresh cancellation token.
    pub fn new(pipeline: Pipeline) -> Self {
        Self { cancel: CancelToken::new(), progress: ProgressReporter::silent(pipeline), force: false }
    }
}

/// Final machine-readable summary of one run (printed to stdout by the CLI).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptimizeReport {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub schema_version: u32,
    pub pipeline: Pipeline,
    pub input: String,
    pub output: String,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub elapsed_ms: u64,
    /// Points, splats or triangles written at full resolution.
    pub items: u64,
    /// Octree nodes, LOD nodes or tiles written.
    pub nodes: u64,
    pub max_depth: u32,
    pub warnings: Vec<String>,
    pub details: serde_json::Value,
}

impl OptimizeReport {
    pub(crate) fn new(pipeline: Pipeline, input: &Path, output: &Path) -> Self {
        Self {
            kind: "report",
            schema_version: SCHEMA_VERSION,
            pipeline,
            input: input.display().to_string(),
            output: output.display().to_string(),
            input_bytes: std::fs::metadata(input).map(|m| m.len()).unwrap_or(0),
            output_bytes: 0,
            elapsed_ms: 0,
            items: 0,
            nodes: 0,
            max_depth: 0,
            warnings: Vec::new(),
            details: serde_json::Value::Null,
        }
    }
}

/// Total size of a file or of every file below a directory.
pub fn output_size(path: &Path) -> u64 {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => {
            std::fs::read_dir(path).map(|entries| entries.flatten().map(|entry| output_size(&entry.path())).sum()).unwrap_or(0)
        }
        Ok(meta) => meta.len(),
        Err(_) => 0,
    }
}

#[cfg(feature = "tiles")]
pub(crate) fn read_input(path: &Path) -> Result<Vec<u8>> {
    std::fs::read(path).map_err(|error| OptimizerError::io(path, error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_is_throttled_but_stage_changes_and_completion_pass() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let reporter = ProgressReporter::new(
            Pipeline::Copc,
            Arc::new(move |event: &OptimizeProgress| {
                sink.lock().unwrap().push(serde_json::to_value(event).unwrap());
            }),
        );
        for i in 0..1000 {
            reporter.report(Stage::Encode, i, 1000);
        }
        reporter.report(Stage::Encode, 1000, 1000);
        reporter.report(Stage::Write, 0, 10);
        let events = events.lock().unwrap();
        assert!(events.len() <= 4, "{events:?}");
        assert_eq!(events[0]["type"], "progress");
        assert_eq!(events[0]["schemaVersion"], 1);
        assert_eq!(events[0]["pipeline"], "copc");
        assert_eq!(events[0]["stage"], "encode");
        assert!(events.iter().any(|e| e["done"] == 1000 && e["fraction"] == 1.0));
        assert_eq!(events.last().unwrap()["stage"], "write");
    }

    #[test]
    fn cancel_token_is_shared() {
        let token = CancelToken::new();
        let clone = token.clone();
        assert!(token.check().is_ok());
        clone.cancel();
        assert!(matches!(token.check(), Err(OptimizerError::Cancelled)));
    }

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn public_types_are_send_and_sync() {
        assert_send_sync::<OptimizeContext>();
        assert_send_sync::<OptimizeReport>();
        assert_send_sync::<CancelToken>();
        assert_send_sync::<OptimizerError>();
    }
}
