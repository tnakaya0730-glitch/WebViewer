//! `webviewer-opt`: command line front end for `optimizer-core`.
//!
//! * Progress: `--progress json` writes throttled NDJSON events to stderr; in that mode stderr
//!   carries JSON lines only (a failure ends with an `error` or `cancelled` event).
//! * Result: one `OptimizeReport` JSON document on stdout (or an error document).
//! * Exit codes: 0 success, 1 failure, 2 unsupported/invalid/too large input,
//!   3 output exists (use `--force`), 130 cancelled (Ctrl-C).

#![cfg_attr(target_os = "wasi", forbid(unsafe_code))]

#[cfg(not(target_os = "wasi"))]
mod interrupt;

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand, ValueEnum};
#[cfg(feature = "copc")]
use optimizer_core::copc::{self, CopcOptions, DEFAULT_MEMORY_BUDGET_MB, MIN_MEMORY_BUDGET_MB};
#[cfg(feature = "sog")]
use optimizer_core::sog::{self, SogCoarsenMode, SogMode, SogOptions};
#[cfg(feature = "tiles")]
use optimizer_core::tiles::TilesOptions;
use optimizer_core::{
    CancelToken, OptimizeContext, OptimizeProgress, OptimizeReport, OptimizerError, Pipeline, ProgressReporter, Result,
    SCHEMA_VERSION,
};
use serde_json::{Value, json};

#[derive(Parser)]
#[command(name = "webviewer-opt", version, about = "Optimize point clouds, Gaussian splats and meshes for WebViewer")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args, Clone)]
struct Common {
    /// Progress output on stderr.
    #[arg(long, value_enum, default_value_t = ProgressFormat::None, global = true)]
    progress: ProgressFormat,
    /// Replace an existing output file or directory. Overwriting the input in place is rejected.
    #[arg(long, global = true)]
    force: bool,
    /// Include extended details in the JSON report.
    #[arg(long = "json", global = true)]
    json: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ProgressFormat {
    None,
    Json,
}

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ModeArg {
    Bundle,
    Streamed,
}

#[derive(Clone, Copy, ValueEnum)]
enum CoarsenArg {
    Merge,
    Subsample,
}

#[derive(Subcommand)]
enum Command {
    /// LAS/LAZ (1.2-1.4, PDRF 0-3/6-8) to COPC 1.0 (.copc.laz).
    #[cfg(feature = "copc")]
    Copc {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        /// Refuse an input above this many points (unlimited by default).
        #[arg(long)]
        max_points: Option<u64>,
        /// COPC conversion memory budget in MiB.
        #[arg(long, default_value_t = DEFAULT_MEMORY_BUDGET_MB,
            value_parser = clap::value_parser!(u64).range(MIN_MEMORY_BUDGET_MB..=u64::MAX / (1024 * 1024)))]
        memory_budget_mb: u64,
        /// Parent directory for the temporary COPC scratch storage.
        #[arg(long)]
        temp_dir: Option<PathBuf>,
        /// Target maximum number of hierarchy entries in a page.
        #[arg(long, value_parser = clap::value_parser!(u32).range(8..=i32::MAX as i64 / 32))]
        hierarchy_page_limit: Option<u32>,
        /// Points kept in a node before it is split.
        #[arg(long, default_value_t = 100_000)]
        leaf_points: usize,
        #[command(flatten)]
        common: Common,
    },
    /// 3DGS .ply to SOG v2 (.sog) or Streamed SOG (directory with lod-meta.json).
    #[cfg(feature = "sog")]
    Sog {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, value_enum, default_value_t = ModeArg::Bundle)]
        mode: ModeArg,
        /// Coarsening strategy for Streamed SOG.
        #[arg(long, value_enum, default_value_t = CoarsenArg::Merge)]
        coarsen: CoarsenArg,
        /// SOG conversion memory budget in MiB.
        #[arg(long, default_value_t = sog::DEFAULT_MEMORY_BUDGET_MB,
            value_parser = clap::value_parser!(u64).range(512..=u64::MAX / (1024 * 1024)))]
        memory_budget_mb: u64,
        /// Parent directory for temporary SOG scratch files.
        #[arg(long)]
        temp_dir: Option<PathBuf>,
        /// Streamed leaves hold up to 4x this many splats, capped by the chunk size.
        #[arg(long, default_value_t = 16_384)]
        min_node_splats: usize,
        /// Maximum splats per streamed chunk file (default 262144, about 21 MiB decoded).
        #[arg(long, default_value_t = optimizer_core::sog::DEFAULT_MAX_FILE_SPLATS)]
        max_file_splats: usize,
        /// Maximum spherical harmonics palette entries (<= 65535).
        #[arg(long, default_value_t = optimizer_core::sog::MAX_PALETTE)]
        sh_palette: usize,
        /// Write a fresh streamed directory directly, publishing lod-meta.json last.
        #[arg(long)]
        no_atomic_publish: bool,
        /// Use the browser-specific memory and chunk-size limits.
        #[arg(long)]
        browser_budget: bool,
        /// WASI encoder worker slots.
        #[arg(long, default_value_t = 0)]
        external_encoders: usize,
        #[command(flatten)]
        common: Common,
    },
    /// Encode one serialized Streamed SOG chunk job.
    #[cfg(feature = "sog")]
    EncodeChunk { job: PathBuf, outdir: PathBuf },
    /// GLB to 3D Tiles 1.1 (directory with tileset.json).
    #[cfg(feature = "tiles")]
    Tiles {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        /// Maximum triangles per leaf tile.
        #[arg(long, default_value_t = 32_768)]
        max_triangles: usize,
        /// Vertex clustering cells along the longest edge of a parent tile.
        #[arg(long, default_value_t = 48)]
        simplify_grid: u32,
        /// Split the tree into external sub_*.json tilesets.
        #[arg(long)]
        nested: bool,
        /// Tree levels per external tileset (>= 4).
        #[arg(long, default_value_t = 4)]
        nested_levels: usize,
        #[command(flatten)]
        common: Common,
    },
    /// Summarize and validate an input or output (LAS/LAZ/COPC, PLY, .sog, GLB, tileset, Streamed SOG).
    Inspect {
        path: PathBuf,
        /// Read only the bounded format header and file size.
        #[arg(long)]
        header_only: bool,
    },
    /// Pick the pipeline from the input extension (.las/.laz, .ply, .glb).
    #[cfg(all(feature = "copc", feature = "sog", feature = "tiles"))]
    Auto {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[command(flatten)]
        common: Common,
    },
}

impl Command {
    /// Progress format of the command (`inspect` has none).
    fn progress(&self) -> ProgressFormat {
        match self {
            #[cfg(feature = "copc")]
            Command::Copc { common, .. } => common.progress,
            #[cfg(feature = "sog")]
            Command::Sog { common, .. } => common.progress,
            #[cfg(feature = "sog")]
            Command::EncodeChunk { .. } => ProgressFormat::None,
            #[cfg(feature = "tiles")]
            Command::Tiles { common, .. } => common.progress,
            #[cfg(all(feature = "copc", feature = "sog", feature = "tiles"))]
            Command::Auto { common, .. } => common.progress,
            Command::Inspect { .. } => ProgressFormat::None,
        }
    }
}

fn context(pipeline: Pipeline, common: &Common, cancel: CancelToken) -> OptimizeContext {
    let progress = match common.progress {
        ProgressFormat::None => ProgressReporter::silent(pipeline),
        ProgressFormat::Json => ProgressReporter::new(
            pipeline,
            Arc::new(|event: &OptimizeProgress| {
                if let Ok(line) = serde_json::to_string(event) {
                    let mut err = std::io::stderr().lock();
                    let _ = writeln!(err, "{line}");
                }
            }),
        ),
    };
    OptimizeContext { cancel, progress, force: common.force }
}

fn extension(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

fn run(command: Command, cancel: CancelToken) -> Result<Value> {
    let legacy_copc_report = match &command {
        #[cfg(feature = "copc")]
        Command::Copc { common, .. } => !common.json,
        #[cfg(all(feature = "copc", feature = "sog", feature = "tiles"))]
        Command::Auto { common, .. } => !common.json,
        _ => false,
    };
    let mut report: OptimizeReport = match command {
        #[cfg(feature = "copc")]
        Command::Copc { input, output, max_points, memory_budget_mb, temp_dir, hierarchy_page_limit, leaf_points, common } => {
            let options = CopcOptions {
                max_points,
                memory_budget_bytes: memory_budget_mb * 1024 * 1024,
                temp_dir,
                hierarchy_page_limit: hierarchy_page_limit.map(|limit| limit as usize),
                leaf_capacity: leaf_points,
                ..Default::default()
            };
            copc::convert(&input, &output, &options, &context(Pipeline::Copc, &common, cancel))?
        }
        #[cfg(feature = "sog")]
        Command::Sog {
            input,
            output,
            mode,
            coarsen,
            memory_budget_mb,
            temp_dir,
            min_node_splats,
            max_file_splats,
            sh_palette,
            no_atomic_publish,
            browser_budget,
            external_encoders,
            common,
        } => {
            if !browser_budget && memory_budget_mb < sog::MIN_MEMORY_BUDGET_MB {
                return Err(OptimizerError::TooLarge(format!("SOG requires at least {} MiB", sog::MIN_MEMORY_BUDGET_MB)));
            }
            let mode = if mode == ModeArg::Bundle { SogMode::Bundle } else { SogMode::Streamed };
            let coarsen = match coarsen {
                CoarsenArg::Merge => SogCoarsenMode::Merge,
                CoarsenArg::Subsample => SogCoarsenMode::Subsample,
            };
            let options = SogOptions {
                mode,
                coarsen,
                min_node_splats,
                max_file_splats,
                sh_palette,
                memory_budget_bytes: memory_budget_mb * 1024 * 1024,
                temp_dir,
                no_atomic_publish,
                browser_budget,
                external_encoders,
                ..SogOptions::default()
            };
            optimizer_core::sog::convert(&input, &output, &options, &context(Pipeline::Sog, &common, cancel))?
        }
        #[cfg(feature = "sog")]
        Command::EncodeChunk { job, outdir } => {
            let count = sog::encode_chunk_job(&job, &outdir, &cancel)?;
            return Ok(json!({ "type": "chunk", "count": count }));
        }
        #[cfg(feature = "tiles")]
        Command::Tiles { input, output, max_triangles, simplify_grid, nested, nested_levels, common } => {
            let options = TilesOptions { max_triangles, simplify_grid, nested, nested_levels };
            optimizer_core::tiles::convert(&input, &output, &options, &context(Pipeline::Tiles, &common, cancel))?
        }
        #[cfg(all(feature = "copc", feature = "sog", feature = "tiles"))]
        Command::Auto { input, output, common } => match extension(&input).as_str() {
            "las" | "laz" => optimizer_core::copc::convert(
                &input,
                &output,
                &CopcOptions::default(),
                &context(Pipeline::Copc, &common, cancel),
            )?,
            "ply" => {
                let count = optimizer_core::inspect_header(&input)?
                    .splat_count
                    .ok_or_else(|| OptimizerError::UnsupportedInput("PLY without Gaussian splat properties".into()))?;
                let mode = if count > sog::MAX_BUNDLE_SPLATS as u64 || extension(&output) != "sog" {
                    SogMode::Streamed
                } else {
                    SogMode::Bundle
                };
                let options = SogOptions { mode, ..SogOptions::default() };
                optimizer_core::sog::convert(&input, &output, &options, &context(Pipeline::Sog, &common, cancel))?
            }
            "glb" => optimizer_core::tiles::convert(
                &input,
                &output,
                &TilesOptions::default(),
                &context(Pipeline::Tiles, &common, cancel),
            )?,
            other => {
                return Err(OptimizerError::UnsupportedInput(format!(
                    "cannot pick a pipeline for .{other} (expected .las, .laz, .ply or .glb)"
                )));
            }
        },
        Command::Inspect { path, header_only: true } => {
            let file = if path.is_dir() {
                ["lod-meta.json", "tileset.json", "meta.json"]
                    .into_iter()
                    .map(|name| path.join(name))
                    .find(|file| file.is_file())
                    .ok_or_else(|| OptimizerError::UnsupportedInput("directory has no supported asset manifest".into()))?
            } else {
                path.clone()
            };
            let header = optimizer_core::inspect_header(&file)?;
            let body = inspect_summary(&header)?;
            return Ok(json!({ "type": "inspect", "schemaVersion": SCHEMA_VERSION, "kind": header.format,
                "path": path, "summary": body }));
        }
        Command::Inspect { path, header_only: false } => return inspect(&path),
    };
    // Preserve the original v1 CLI report for in-memory runs unless extended
    // details were requested. Core callers and out-of-core reports always have mode.
    if legacy_copc_report
        && report.pipeline == Pipeline::Copc
        && report.details["mode"] == "in-memory"
        && let Some(details) = report.details.as_object_mut()
    {
        details.remove("mode");
    }
    serde_json::to_value(report).map_err(|e| OptimizerError::Encode(e.to_string()))
}

fn read(path: &Path) -> Result<Vec<u8>> {
    std::fs::read(path).map_err(|e| OptimizerError::io(path, e))
}

fn inspect_summary(header: &optimizer_core::AssetHeader) -> Result<Value> {
    let mut body = serde_json::to_value(header).map_err(|e| OptimizerError::Encode(e.to_string()))?;
    if header.format == optimizer_core::AssetFormat::Ply {
        body["splats"] = json!(header.splat_count);
        body["droppedNonFinite"] = Value::Null;
        body["countSource"] = json!("header");
    }
    Ok(body)
}

fn inspect(path: &Path) -> Result<Value> {
    let summary = |kind: &str, body: Value| json!({ "type": "inspect", "schemaVersion": SCHEMA_VERSION, "kind": kind, "path": path, "summary": body });
    if path.is_dir() {
        if path.join("lod-meta.json").exists() {
            let meta: Value = serde_json::from_slice(&read(&path.join("lod-meta.json"))?)
                .map_err(|e| OptimizerError::InvalidInput(e.to_string()))?;
            let mut nodes = 0usize;
            let mut splats = 0u64;
            let mut stack = vec![&meta["tree"]];
            while let Some(node) = stack.pop() {
                nodes += 1;
                for lod in node["lods"].as_object().into_iter().flat_map(|m| m.values()) {
                    splats += lod["count"].as_u64().unwrap_or(0);
                }
                stack.extend(node["children"].as_array().into_iter().flatten());
            }
            return Ok(summary(
                "streamed-sog",
                json!({
                    "lodLevels": meta["lodLevels"], "hierarchical": meta["hierarchical"], "files": meta["filenames"],
                    "nodes": nodes, "lodSplats": splats,
                }),
            ));
        }
        return inspect(&path.join("tileset.json"));
    }
    if extension(path) == "ply" {
        return Ok(summary("ply", inspect_summary(&optimizer_core::inspect_header(path)?)?));
    }
    let file = std::fs::File::open(path).map_err(|error| OptimizerError::io(path, error))?;
    let mut prefix = Vec::new();
    #[cfg(feature = "copc")]
    let prefix_limit = copc::COPC_INFO_END as u64;
    #[cfg(not(feature = "copc"))]
    let prefix_limit = 4;
    file.take(prefix_limit).read_to_end(&mut prefix).map_err(|error| OptimizerError::io(path, error))?;
    #[cfg(feature = "copc")]
    if prefix.starts_with(b"LASF") {
        if prefix.len() > 393 && &prefix[377..381] == b"copc" {
            let mut decoded = 0u64;
            let mut info = copc::decode_copc_from_file(path, |entry, _| {
                decoded += entry.point_count as u64;
                Ok(())
            })?;
            let max_depth = info.entries.iter().map(|e| e.key.d).max().unwrap_or(0);
            let entries = info.entries.len();
            info.entries.clear();
            let mut body = serde_json::to_value(&info).map_err(|e| OptimizerError::Encode(e.to_string()))?;
            body["entries"] = json!(entries);
            body["maxDepth"] = json!(max_depth);
            body["decodedPoints"] = json!(decoded);
            body["countsMatch"] = json!(decoded == info.point_count);
            return Ok(summary("copc", body));
        }
        let cloud = copc::read_las_metadata(path)?;
        return Ok(summary(
            "las",
            json!({
                "version": format!("{}.{}", cloud.source_version.0, cloud.source_version.1),
                "pointFormat": cloud.source_format, "points": cloud.count, "extraBytes": cloud.extra_bytes,
                "hasWkt": cloud.wkt.is_some(), "warnings": cloud.warnings,
            }),
        ));
    }
    if prefix.starts_with(b"ply\n") || prefix.starts_with(b"ply\r") {
        return Ok(summary("ply", inspect_summary(&optimizer_core::inspect_header(path)?)?));
    }
    let bytes = read(path)?;
    if bytes.starts_with(b"PK") {
        let files = optimizer_core::zip_store::read_store_zip(&bytes)?;
        let meta = files
            .iter()
            .find(|(name, _)| name == "meta.json")
            .and_then(|(_, data)| serde_json::from_slice::<Value>(data).ok())
            .unwrap_or(Value::Null);
        return Ok(summary(
            "sog",
            json!({
                "files": files.iter().map(|(n, d)| json!({ "name": n, "bytes": d.len() })).collect::<Vec<_>>(),
                "version": meta["version"], "count": meta["count"], "shBands": meta["shN"]["bands"],
            }),
        ));
    }
    #[cfg(feature = "tiles")]
    if bytes.starts_with(b"glTF") {
        let (doc, bin) = optimizer_core::tiles::parse_glb(&bytes)?;
        return Ok(summary(
            "glb",
            json!({
                "meshes": doc["meshes"].as_array().map_or(0, Vec::len), "materials": doc["materials"].as_array().map_or(0, Vec::len),
                "extensionsUsed": doc["extensionsUsed"], "binBytes": bin.len(), "rootTranslation": doc["nodes"][0]["translation"],
            }),
        ));
    }
    if let Ok(doc) = serde_json::from_slice::<Value>(&bytes)
        && doc["root"].is_object()
    {
        let mut tiles = 0usize;
        let mut depth = 0usize;
        let mut externals = Vec::new();
        let mut stack = vec![(&doc["root"], 0usize)];
        while let Some((tile, d)) = stack.pop() {
            tiles += 1;
            depth = depth.max(d);
            if let Some(uri) = tile["content"]["uri"].as_str().filter(|u| u.ends_with(".json")) {
                externals.push(uri.to_string());
            }
            stack.extend(tile["children"].as_array().into_iter().flatten().map(|c| (c, d + 1)));
        }
        return Ok(summary(
            "tileset",
            json!({
                "version": doc["asset"]["version"], "geometricError": doc["geometricError"], "tiles": tiles,
                "maxDepth": depth, "externalTilesets": externals, "rootBox": doc["root"]["boundingVolume"]["box"],
            }),
        ));
    }
    Err(OptimizerError::UnsupportedInput(format!("cannot inspect {}", path.display())))
}

/// Test hook (debug builds only): simulate Ctrl-C after `WEBVIEWER_OPT_CANCEL_AFTER_MS` milliseconds.
#[cfg(debug_assertions)]
fn install_test_cancel_hook(cancel: &CancelToken) {
    if let Some(ms) = std::env::var("WEBVIEWER_OPT_CANCEL_AFTER_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        let token = cancel.clone();
        if ms == 0 {
            token.cancel();
        }
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            token.cancel();
        });
    }
}

#[cfg(not(debug_assertions))]
fn install_test_cancel_hook(_: &CancelToken) {}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let cancel = CancelToken::new();
    #[cfg(not(target_os = "wasi"))]
    interrupt::install(cancel.clone());
    install_test_cancel_hook(&cancel);
    let progress = cli.command.progress();
    match run(cli.command, cancel) {
        Ok(value) => {
            println!("{value}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            let document = json!({
                "type": "error", "schemaVersion": SCHEMA_VERSION, "code": error.code(), "message": error.to_string(),
            });
            println!("{document}");
            if progress == ProgressFormat::Json {
                // Keep stderr machine-readable: one final structured event instead of free text.
                let kind = if matches!(error, OptimizerError::Cancelled) { "cancelled" } else { "error" };
                let event = json!({
                    "type": kind, "schemaVersion": SCHEMA_VERSION, "code": error.code(), "message": error.to_string(),
                });
                let _ = writeln!(std::io::stderr().lock(), "{event}");
            } else {
                eprintln!("webviewer-opt: {error}");
            }
            ExitCode::from(error.exit_code() as u8)
        }
    }
}
