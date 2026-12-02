use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

use crate::atomic::PartialDir;
use crate::{CancelToken, OptimizeProgress, Pipeline, ProgressReporter};

use super::*;
use crate::sog::{SogMode, decode_webp, write_ply};

struct TestDir(std::path::PathBuf);

impl TestDir {
    fn new() -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "webviewer-test-sog-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn fixture(coefficients: usize) -> Splats {
    let mut splats = Splats::with_capacity(coefficients, 360);
    for i in 0..360 {
        let mut p = [0.25; 3];
        if i < 10 {
            p[0] += i as f32 * -0.001;
        } else if i == 359 {
            p[0] = 1e6;
        }
        splats.position.push(p);
        splats.scale.push([-1.0, -2.0, -3.0]);
        splats.rotation.push([0.7, 0.2, 0.3, 0.4]);
        splats.dc.push([i as f32 * 0.017, -0.1, 0.4]);
        splats.opacity.push(-1.0);
        splats.rest.extend((0..3 * coefficients).map(|k| (k * 71 + i * 19) as f32 * 0.002 - 0.6));
    }
    splats
}

fn test_options() -> SogOptions {
    SogOptions {
        mode: SogMode::Streamed,
        min_node_splats: 4,
        force_out_of_core: true,
        bucket_cap_override: Some(21),
        sh_palette: 16,
        ..SogOptions::default()
    }
}

fn survey(ply: &mut PlyFile, ctx: &OptimizeContext) -> spill::Survey {
    let mut survey = spill::Survey::new();
    ply.scan(&ctx.cancel, |record| {
        survey.visit(record);
        Ok(())
    })
    .unwrap();
    survey
}

fn validate_chunks(meta: &Value, files: &BTreeMap<String, Vec<u8>>, expected_leaves: u64) {
    let mut stack = vec![(&meta["tree"], 0)];
    let names = meta["filenames"].as_array().unwrap();
    let mut ranges = vec![Vec::new(); names.len()];
    let mut leaves = 0;
    while let Some((node, depth)) = stack.pop() {
        assert!(depth < MAX_LOD_DEPTH);
        let (level, range) = node["lods"].as_object().unwrap().iter().next().unwrap();
        assert_eq!(level.parse::<u64>().unwrap(), node["level"].as_u64().unwrap());
        let count = range["count"].as_u64().unwrap();
        assert!((1..=16).contains(&count));
        ranges[range["file"].as_u64().unwrap() as usize].push((range["offset"].as_u64().unwrap(), count));
        if let Some(children) = node["children"].as_array() {
            assert!((2..=8).contains(&children.len()));
            stack.extend(children.iter().map(|child| (child, depth + 1)));
        } else {
            leaves += count;
        }
    }
    assert_eq!(leaves, expected_leaves);
    for (name, mut ranges) in names.iter().zip(ranges) {
        let name = name.as_str().unwrap();
        let directory = name.strip_suffix("meta.json").unwrap();
        let chunk: Value = serde_json::from_slice(&files[name]).unwrap();
        ranges.sort_unstable();
        let mut end = 0;
        for (offset, count) in ranges {
            assert_eq!(offset, end);
            end += count;
        }
        assert_eq!(end, chunk["count"].as_u64().unwrap());
        for field in ["means", "scales", "quats", "sh0", "shN"] {
            for name in chunk[field]["files"].as_array().into_iter().flatten() {
                let (width, height, rgba) = decode_webp(&files[&format!("{directory}{}", name.as_str().unwrap())]).unwrap();
                assert_eq!(rgba.len(), width * height * 4);
            }
        }
    }
}

#[test]
fn bounded_out_of_core_saturates_summaries_and_chunks_deterministically_on_sh0_sh1_sh3() {
    let dir = TestDir::new();
    let ctx = OptimizeContext::new(Pipeline::Sog);
    let options = test_options();
    for coefficients in [0, 3, 15] {
        let input = dir.path().join(format!("sh{coefficients}.ply"));
        fs::write(&input, write_ply(&fixture(coefficients))).unwrap();
        let run = |threads| {
            rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap().install(|| {
                let mut plan = SogMemoryPlan::new(&options, coefficients, rayon::current_num_threads()).unwrap();
                plan.summary_budget = record_bytes(coefficients) * 5;
                plan.packer_budget = record_bytes(coefficients) * 22;
                let mut ply = PlyFile::open(&input).unwrap();
                let survey = survey(&mut ply, &ctx);
                let scratch = ScratchDir::new(&input, None).unwrap();
                let files = Mutex::new(BTreeMap::new());
                let result = encode(Source::File(&mut ply, survey), &options, &plan, &scratch, &ctx, |name, bytes| {
                    files.lock().unwrap().insert(name, bytes);
                    Ok(())
                })
                .unwrap();
                assert!(result.spilled_summaries);
                assert!(result.max_depth <= 7, "coincident depth: {}", result.max_depth);
                let files = files.into_inner().unwrap();
                let raw = serde_json::to_vec(&result.manifest).unwrap();
                let meta: Value = serde_json::from_slice(&raw).unwrap();
                assert!(meta["filenames"].as_array().unwrap().len() >= 17);
                validate_chunks(&meta, &files, 360);
                (raw, files)
            })
        };
        assert_eq!(run(1), run(3));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[test]
fn cancelled_scoped_encoding_leaves_no_partial_or_scratch() {
    let dir = TestDir::new();
    let options = test_options();
    let input = dir.path().join("in.ply");
    let target = dir.path().join("out");
    fs::write(&input, write_ply(&fixture(3))).unwrap();
    let ctx = OptimizeContext::new(Pipeline::Sog);
    let result = (|| {
        let partial = PartialDir::new(&target, false)?;
        let scratch = ScratchDir::new(&target, None)?;
        let mut ply = PlyFile::open(&input)?;
        let survey = survey(&mut ply, &ctx);
        let mut plan = SogMemoryPlan::new(&options, 3, rayon::current_num_threads())?;
        plan.packer_budget = record_bytes(3) * 16;
        let writes = AtomicU64::new(0);
        let result = encode(Source::File(&mut ply, survey), &options, &plan, &scratch, &ctx, |name, bytes| {
            partial.write_cancellable(&name, &bytes, &ctx.cancel)?;
            if writes.fetch_add(1, Ordering::Relaxed) == 0 {
                ctx.cancel.cancel();
            }
            Ok(())
        });
        assert!(writes.load(Ordering::Relaxed) >= 1);
        result.map(|_| ())
    })();
    assert!(matches!(result, Err(OptimizerError::Cancelled)));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    let partial = PartialDir::new(&target, false).unwrap();
    let staged = partial.path().to_owned();
    fs::remove_dir(&staged).unwrap();
    assert!(matches!(partial.write_cancellable("some/deep/path", &[], &ctx.cancel), Err(OptimizerError::Cancelled)));
    assert!(partial.write_cancellable("some/deep/path", &[], &CancelToken::new()).is_err());
    assert!(!staged.exists());
}

#[test]
fn crlf_and_line_anchored_header_match_slice_and_file_reader() {
    let dir = TestDir::new();
    let splats = fixture(3);
    let bytes = write_ply(&splats);
    let start = bytes.windows(11).position(|s| s == b"end_header\n").unwrap() + 11;
    let header = std::str::from_utf8(&bytes[..start])
        .unwrap()
        .replace("end_header\n", "comment end_header\nend_header\n")
        .replace('\n', "\r\n");
    let mut crlf = header.into_bytes();
    crlf.extend_from_slice(&bytes[start..]);
    let path = dir.path().join("crlf.ply");
    fs::write(&path, &crlf).unwrap();
    assert_eq!(crate::sog::read_ply(&crlf).unwrap(), (splats.clone(), 0));
    assert_eq!(PlyFile::open(&path).unwrap().collect(&CancelToken::new()).unwrap(), (splats, 0));
    assert_eq!(crate::inspect_header(&path).unwrap().splat_count, Some(360));
}

#[test]
fn oversized_and_truncated_headers_fail_before_point_allocation() {
    let dir = TestDir::new();
    let path = dir.path().join("bad.ply");
    let bytes = write_ply(&fixture(0));
    let end = bytes.windows(11).position(|s| s == b"end_header\n").unwrap() + 11;
    let header = std::str::from_utf8(&bytes[..end]).unwrap();
    for count in ["18446744073709551615", "999999999"] {
        let invalid = header.replace("vertex 360", &format!("vertex {count}"));
        fs::write(&path, &invalid).unwrap();
        assert!(matches!(PlyFile::open(&path), Err(OptimizerError::InvalidInput(_))));
        assert!(matches!(crate::sog::read_ply(invalid.as_bytes()), Err(OptimizerError::InvalidInput(_))));
    }
    let oversized = header.replace("end_header", &format!("comment {}\nend_header", "x".repeat(1024 * 1024)));
    assert!(matches!(crate::sog::read_ply(oversized.as_bytes()), Err(OptimizerError::InvalidInput(_))));
}

#[test]
fn asymmetric_sh_records_preserve_channel_major_order_with_and_without_mass() {
    for coefficients in [3, 15] {
        let src = fixture(coefficients);
        let codec = Codec::new(coefficients);
        let mut record = [0.0; super::super::ply::MAX_FIELDS];
        let mut bytes = [0; super::super::spill::MAX_RECORD_BYTES];
        let mut decoded = record;
        src.record(5, &mut record);
        let mass = [0.053, 0.061, 0.072];
        for value in [None, Some(mass)] {
            let packed = codec.pack(&record, value, &mut bytes);
            assert_eq!(codec.unpack(packed, &mut decoded), value.unwrap_or_default());
            assert_eq!(record.map(f32::to_bits), decoded.map(f32::to_bits));
            let mut out = Splats::with_capacity(coefficients, 1);
            out.push_record(&decoded);
            for channel in 0..3 {
                let range = channel * coefficients..(channel + 1) * coefficients;
                assert_eq!(&out.rest_of(0)[range.clone()], &src.rest_of(5)[range]);
            }
        }
    }
}

#[test]
fn memory_plan_observes_floors_and_default_leaf_refinement_capacity() {
    let options = SogOptions { memory_budget_bytes: 768 * super::super::memory::MIB, ..SogOptions::default() };
    for coefficients in [0, 3, 8] {
        let plan = SogMemoryPlan::new(&options, coefficients, 8).unwrap();
        assert_eq!(plan.leaf_capacity, 65_536);
        assert!(plan.summary_budget <= 128 * super::super::memory::MIB);
        assert!(plan.packer_budget <= 256 * super::super::memory::MIB);
        assert!((1..=8).contains(&plan.encode_slots));
        assert!(plan.bucket_ram_cap > 65_536);
    }
    assert!(matches!(SogMemoryPlan::new(&options, 15, 8), Err(OptimizerError::TooLarge(_))));
    let options = SogOptions { memory_budget_bytes: 1024 * super::super::memory::MIB, ..options };
    let plan = SogMemoryPlan::new(&options, 15, 8).unwrap();
    assert_eq!(plan.max_file_splats, 65_536);
    assert_eq!(plan.leaf_capacity, 65_536);
    assert!(spill::preflight(10_000_000, plan.leaf_capacity).is_ok());
    assert!(matches!(spill::preflight(1_000_000_000, plan.leaf_capacity), Err(OptimizerError::TooLarge(_))));
}

#[test]
fn browser_budgets_and_external_slots_are_independent_of_native_rayon() {
    use super::super::memory::MIB;
    let options = SogOptions { browser_budget: true, memory_budget_bytes: 512 * MIB, ..SogOptions::default() };
    for coefficients in [0, 3, 8] {
        assert!(SogMemoryPlan::new(&options, coefficients, 1).is_ok());
    }
    assert!(SogMemoryPlan::new(&options, 15, 1).is_err());
    let options = SogOptions { memory_budget_bytes: 768 * MIB, external_encoders: 4, ..options };
    let plan = SogMemoryPlan::new(&options, 15, 1).unwrap();
    assert_eq!(plan.max_file_splats, 65_536);
    assert_eq!(plan.sh_palette, 16_384);
    assert_eq!(plan.encode_slots, 4);
    assert_eq!(
        SogMemoryPlan::new(&SogOptions { external_encoders: 1, ..options }, 15, 1).unwrap().bucket_ram_cap,
        plan.bucket_ram_cap
    );
}

#[test]
fn direct_publish_exposes_the_manifest_only_after_all_chunks() {
    use std::sync::Arc;
    let dir = TestDir::new();
    let input = dir.path().join("source.ply");
    let output = dir.path().join("direct");
    std::fs::write(&input, write_ply(&fixture(3))).unwrap();
    let inspected = output.clone();
    let ctx = OptimizeContext {
        progress: crate::ProgressReporter::new(
            crate::Pipeline::Sog,
            Arc::new(move |event: &crate::OptimizeProgress| {
                if event.stage == Stage::Write && event.done == 0 {
                    assert!(inspected.read_dir().unwrap().next().is_some());
                    assert!(!inspected.join("lod-meta.json").exists());
                }
            }),
        ),
        ..OptimizeContext::new(crate::Pipeline::Sog)
    };
    let options = SogOptions { no_atomic_publish: true, mode: SogMode::Streamed, ..test_options() };
    crate::sog::convert(&input, &output, &options, &ctx).unwrap();
    assert!(output.join("lod-meta.json").is_file());
    assert!(crate::sog::convert(&input, &output, &options, &ctx).is_err());
}

#[test]
fn memory_plan_caps_nodes_to_effective_chunk_size() {
    use super::super::memory::MIB;

    let options = SogOptions { min_node_splats: 100, max_file_splats: 200, ..SogOptions::default() };
    let plan = SogMemoryPlan::new(&options, 0, 8).unwrap();
    assert_eq!(plan.leaf_capacity, 200);
    let sh3 = SogOptions { min_node_splats: 32_768, memory_budget_bytes: 1024 * MIB, ..SogOptions::default() };
    let plan = SogMemoryPlan::new(&sh3, 15, 8).unwrap();
    assert_eq!((plan.leaf_capacity, plan.max_file_splats), (65_536, 65_536));
    for (options, coefficients) in
        [(SogOptions { min_node_splats: 201, ..options }, 0), (SogOptions { min_node_splats: 65_537, ..sh3 }, 15)]
    {
        let Err(OptimizerError::TooLarge(message)) = SogMemoryPlan::new(&options, coefficients, 8) else {
            panic!("expected incompatible node and chunk sizes to fail during planning");
        };
        assert!(message.contains("--min-node-splats") && message.contains("--max-file-splats"));
        assert_eq!(message.contains("--memory-budget-mb"), coefficients == 15);
    }
}

#[test]
fn declared_node_limit_is_checked_before_reading_records() {
    let dir = TestDir::new();
    let input = dir.path().join("in.ply");
    let bytes = write_ply(&fixture(0));
    let end = bytes.windows(11).position(|s| s == b"end_header\n").unwrap() + 11;
    let header = std::str::from_utf8(&bytes[..end]).unwrap().replace("vertex 360", "vertex 40000");
    fs::write(&input, &header).unwrap();
    File::options().write(true).open(&input).unwrap().set_len(header.len() as u64 + 40_000 * record_bytes(0)).unwrap();
    let ctx = OptimizeContext {
        progress: ProgressReporter::new(
            Pipeline::Sog,
            std::sync::Arc::new(|event: &OptimizeProgress| {
                panic!("unexpected progress before rejecting declared count: {event:?}");
            }),
        ),
        ..OptimizeContext::new(Pipeline::Sog)
    };
    let options = SogOptions { min_node_splats: 1, ..test_options() };
    let result = crate::sog::convert(&input, &dir.path().join("out"), &options, &ctx);
    assert!(matches!(result, Err(OptimizerError::TooLarge(message)) if message.contains("estimated")));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn slice_reader_skips_an_element_before_vertex() {
    let splats = fixture(3);
    let bytes = write_ply(&splats);
    let end = bytes.windows(11).position(|s| s == b"end_header\n").unwrap() + 11;
    let header = std::str::from_utf8(&bytes[..end])
        .unwrap()
        .replace("element vertex", "element camera 1\nproperty double focal_length\nproperty uchar flags\nelement vertex");
    let mut with_camera = header.into_bytes();
    with_camera.extend_from_slice(&35.5_f64.to_le_bytes());
    with_camera.push(3);
    with_camera.extend_from_slice(&bytes[end..]);
    assert_eq!(crate::sog::read_ply_cancellable(&with_camera, &CancelToken::new()).unwrap(), (splats, 0));
}

#[test]
fn inspecting_a_large_manifest_counts_all_leaf_splats() {
    let dir = TestDir::new();
    let manifest = dir.path().join("lod-meta.json");
    let leaf = serde_json::json!({
        "bound": { "min": [-1, -1, -1], "max": [1, 1, 1] },
        "level": 0, "lods": { "0": { "file": 0, "offset": 0, "count": 32 } }
    });
    let raw = serde_json::json!({
        "hierarchical": true, "filenames": ["lod0_0/meta.json"], "lodLevels": 4, "version": 1,
        "tree": { "children": vec![leaf; 800] }
    });
    let bytes = serde_json::to_vec(&raw).unwrap();
    assert!(bytes.len() > 64 * 1024);
    fs::write(&manifest, &bytes).unwrap();
    let header = crate::inspect_header(&manifest).unwrap();
    assert_eq!(header.format, crate::AssetFormat::StreamedSog);
    assert_eq!(header.size_bytes, bytes.len() as u64);
    assert_eq!(header.splat_count, Some(800 * 32));
}

#[test]
fn morton_buckets_match_the_in_memory_tree_when_partitions_align() {
    let dir = TestDir::new();
    let input = dir.path().join("in.ply");
    let source = fixture(3);
    let mut aligned = Splats::with_capacity(3, 128);
    for i in 0..128 {
        aligned.push_from(&source, i, 0.0);
        aligned.position[i] = std::array::from_fn(|axis| if (i / 16) & (1 << axis) == 0 { -2.0 } else { 2.0 });
    }
    fs::write(&input, write_ply(&aligned)).unwrap();
    let options = SogOptions { bucket_cap_override: Some(16), ..test_options() };
    let ctx = OptimizeContext::new(Pipeline::Sog);
    let resident = dir.path().join("resident");
    let spilled = dir.path().join("spilled");
    let a = crate::sog::convert(&input, &resident, &SogOptions { force_out_of_core: false, ..options.clone() }, &ctx).unwrap();
    let b = crate::sog::convert(&input, &spilled, &options, &ctx).unwrap();
    assert_eq!(a.details["execution"], "in-memory");
    assert_eq!(b.details["execution"], "out-of-core");
    assert_eq!((a.nodes, b.nodes), (9, 9));
    let index = fs::read(resident.join("lod-meta.json")).unwrap();
    assert_eq!(index, fs::read(spilled.join("lod-meta.json")).unwrap());
    let index: Value = serde_json::from_slice(&index).unwrap();
    for name in index["filenames"].as_array().unwrap() {
        let path = Path::new(name.as_str().unwrap()).parent().unwrap();
        for file in fs::read_dir(resident.join(path)).unwrap() {
            let file = file.unwrap();
            assert_eq!(fs::read(file.path()).unwrap(), fs::read(spilled.join(path).join(file.file_name())).unwrap());
        }
    }
}

#[test]
fn per_level_limits_flush_only_the_triggering_chunk() {
    let source = fixture(0);
    let points = |count| {
        let mut splats = Splats::with_capacity(0, count);
        for i in 0..count {
            splats.push_from(&source, i, 0.0);
        }
        splats
    };
    let options = SogOptions { min_node_splats: 2, max_file_splats: 16, ..SogOptions::default() };
    let plan = SogMemoryPlan::new(&options, 0, 4).unwrap();
    let mut flushed = Vec::new();
    let mut schedule = |name, _, _| {
        flushed.push(name);
        Ok(())
    };
    let mut packer = Packer {
        open: BTreeMap::new(),
        per_level: BTreeMap::new(),
        names: Vec::new(),
        means: Vec::new(),
        bytes: 0,
        schedule: &mut schedule,
        plan: &plan,
        min_node_splats: options.min_node_splats,
    };
    let near = ([0.0; 3], [1.0; 3]);
    let far = ([8.0; 3], [9.0; 3]);
    packer.add(0, &points(12), near, near).unwrap();
    let a = packer.add(1, &points(2), near, near).unwrap();
    let b = packer.add(1, &points(1), ([2.0; 3], [2.0; 3]), ([1.9; 3], [2.1; 3])).unwrap();
    assert_eq!(a.file, b.file, "small nearby node fits within the quantization tolerance");
    let c = packer.add(1, &points(3), far, far).unwrap();
    assert_ne!(a.file, c.file);
    let d = packer.add(1, &points(14), far, far).unwrap();
    assert_ne!(c.file, d.file);
    assert_eq!(packer.open[&0].count, 12);
    assert_eq!(flushed, ["lod1_0", "lod1_1"]);
}

#[test]
fn reports_when_maximum_leaf_siblings_exceed_default_viewer_staging() {
    let dir = TestDir::new();
    let input = dir.path().join("in.ply");
    fs::write(&input, write_ply(&fixture(0))).unwrap();
    let options = SogOptions { mode: SogMode::Streamed, min_node_splats: 16_385, ..SogOptions::default() };
    let report = super::super::convert(&input, &dir.path().join("out"), &options, &OptimizeContext::new(Pipeline::Sog)).unwrap();
    assert!(report.warnings.iter().any(|warning| warning.contains("136 subpages") && warning.contains("512 MiB")));
}

#[test]
fn distant_small_leaves_keep_decoded_means_in_bounds_and_within_tolerance() {
    let mut splats = Splats::with_capacity(0, 33);
    let cluster = (0..31).map(|i| [2_000_000.0, if i < 16 { 0.1 + 0.001 * i as f32 } else { 0.9 - 0.001 * i as f32 }, 1.0]);
    for p in [[1.0, 0.0, 0.0], [999_900.0, 1.0, 0.0]].into_iter().chain(cluster) {
        splats.position.push(p);
        splats.scale.push([-3.0; 3]);
        splats.rotation.push([1.0, 0.0, 0.0, 0.0]);
        splats.dc.push([0.0; 3]);
        splats.opacity.push(1.0);
    }
    let options = SogOptions { min_node_splats: 8, ..SogOptions::default() };
    let output = super::super::encode_streamed(&splats, &options, &OptimizeContext::new(Pipeline::Sog)).unwrap();
    let files = output.files.into_iter().collect::<BTreeMap<_, _>>();
    let mut source = splats.position;
    let names = output.lod_meta["filenames"].as_array().unwrap();
    let mut stack = vec![&output.lod_meta["tree"]];
    let mut isolated = Vec::new();
    while let Some(node) = stack.pop() {
        let range = node["lods"].as_object().unwrap().values().next().unwrap();
        let file = range["file"].as_u64().unwrap() as usize;
        let offset = range["offset"].as_u64().unwrap() as usize;
        let count = range["count"].as_u64().unwrap() as usize;
        let name = names[file].as_str().unwrap();
        let dir = name.strip_suffix("meta.json").unwrap();
        let metadata: Value = serde_json::from_slice(&files[name]).unwrap();
        let means = &metadata["means"];
        let plane = |i| {
            let name = means["files"].get(i).and_then(Value::as_str).unwrap();
            decode_webp(&files[&format!("{dir}{name}")]).unwrap().2
        };
        let (low, high) = (plane(0usize), plane(1usize));
        let bounds = |node: &Value, name: &str, axis| node["bound"][name].get(axis).and_then(Value::as_f64).unwrap();
        let radius = 3.0 * (-3.0_f64).exp();
        let mut original_bound = EMPTY_BOUNDS;
        for i in offset..offset + count {
            let p: [f64; 3] = std::array::from_fn(|axis| {
                let q = u16::from_le_bytes([low[i * 4 + axis], high[i * 4 + axis]]);
                let t = f64::from(q) / 65535.0;
                let v = means["mins"][axis].as_f64().unwrap() * (1.0 - t) + means["maxs"][axis].as_f64().unwrap() * t;
                f64::from((v.signum() * v.abs().exp_m1()) as f32)
            });
            for (axis, value) in p.into_iter().enumerate() {
                assert!(value >= bounds(node, "min", axis) && value <= bounds(node, "max", axis), "{p:?}: {node}");
            }
            if node["children"].is_null() {
                let distance =
                    |point: [f32; 3]| p.into_iter().zip(point.map(f64::from)).map(|(a, b)| (a - b).powi(2)).sum::<f64>();
                let (matched, _) =
                    source.iter().enumerate().min_by(|(_, a), (_, b)| distance(**a).total_cmp(&distance(**b))).unwrap();
                let original = source.swap_remove(matched);
                extend_bounds(
                    &mut original_bound,
                    (original.map(|x| f64::from(x) - radius), original.map(|x| f64::from(x) + radius)),
                );
                for (decoded, original) in p.into_iter().zip(original.map(f64::from)) {
                    let tolerance = (6.0 * (-3.0_f64).exp() * 0.005).max(original.abs() / 1_048_576.0).max(1e-4);
                    assert!((decoded - original).abs() <= tolerance, "{decoded} vs {original}: tolerance {tolerance}");
                }
                if original[0] < 1_000_000.0 {
                    isolated.push(file);
                }
            }
        }
        if let Some(children) = node["children"].as_array() {
            for child in children {
                for axis in 0..3 {
                    assert!(bounds(node, "min", axis) <= bounds(child, "min", axis));
                    assert!(bounds(node, "max", axis) >= bounds(child, "max", axis));
                }
                stack.push(child);
            }
        } else {
            for axis in 0..3 {
                let (min, max) = (means["mins"][axis].as_f64().unwrap(), means["maxs"][axis].as_f64().unwrap());
                let (lo, hi) = (original_bound.0[axis], original_bound.1[axis]);
                let max_abs = lo.abs().max(hi.abs());
                let pad = if min == max { 0.0 } else { world_half_step(min, max, max_abs) + max_abs / 16_777_216.0 + 1e-6 };
                assert!((bounds(node, "min", axis) - (lo - pad)).abs() < 1e-9);
                assert!((bounds(node, "max", axis) - (hi + pad)).abs() < 1e-9);
            }
        }
    }
    assert!(source.is_empty());
    assert_eq!(isolated.len(), 2);
    assert_ne!(isolated[0], isolated[1], "even underfilled chunks must observe the precision limit");
    assert_eq!(output.chunk_files, 4, "nearby far leaves still share one chunk");
}

#[test]
fn pass_three_reports_leaf_and_chunk_progress_before_completion() {
    let dir = TestDir::new();
    let input = dir.path().join("in.ply");
    fs::write(&input, write_ply(&fixture(0))).unwrap();
    let events = std::sync::Arc::new(Mutex::new(Vec::new()));
    let recorder = events.clone();
    let ctx = OptimizeContext {
        progress: ProgressReporter::new(
            Pipeline::Sog,
            std::sync::Arc::new(move |event: &OptimizeProgress| {
                recorder.lock().unwrap().push((event.stage, event.done, event.total));
                if event.stage == Stage::Simplify && event.done == 0 {
                    std::thread::sleep(PROGRESS_INTERVAL);
                }
            }),
        ),
        ..OptimizeContext::new(Pipeline::Sog)
    };
    let options = SogOptions { max_file_splats: 16, ..test_options() };
    let report = crate::sog::convert(&input, &dir.path().join("out"), &options, &ctx).unwrap();
    let events = events.lock().unwrap();
    let files = report.details["files"].as_u64().unwrap();
    assert!(events.iter().any(|&(stage, done, total)| stage == Stage::Simplify && total == 360 && (1..360).contains(&done)));
    assert!(events.contains(&(Stage::Simplify, 360, 360)));
    assert!(events.iter().any(|&(stage, done, _)| stage == Stage::Encode && (1..files).contains(&done)));
    assert!(events.contains(&(Stage::Encode, files, files)));
}

#[test]
fn file_conversion_reports_execution_separately_from_layout_and_coarsening() {
    let dir = TestDir::new();
    let input = dir.path().join("in.ply");
    fs::write(&input, write_ply(&fixture(0))).unwrap();
    let scratch = dir.path().join("scratch");
    let options = SogOptions { temp_dir: Some(scratch.clone()), ..test_options() };
    let ctx = OptimizeContext::new(Pipeline::Sog);
    for coarsen in [SogCoarsenMode::Merge, SogCoarsenMode::Subsample] {
        let options = SogOptions { coarsen, ..options.clone() };
        let label = match coarsen {
            SogCoarsenMode::Merge => "merge",
            SogCoarsenMode::Subsample => "subsample",
        };
        let target = dir.path().join(label);
        let report = crate::sog::convert(&input, &target, &options, &ctx).unwrap();
        assert_eq!(report.items, 360);
        assert_eq!(report.details["mode"], "streamed");
        assert_eq!(report.details["execution"], "out-of-core");
        assert_eq!(report.details["coarsen"], label);
        assert!(target.join("lod-meta.json").exists());
        assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);
    }
}

#[test]
fn file_backed_subsample_matches_in_memory_importance_and_voxel_ranks() {
    let dir = TestDir::new();
    let scratch = ScratchDir::new(&dir.path().join("out"), None).unwrap();
    let cancel = CancelToken::new();
    let mut samples = LegacySamples::new(&scratch, Codec::new(3)).unwrap();
    let mut splats = fixture(3);
    for i in 0..splats.len() {
        splats.position[i] = [(i % 7) as f32, (i / 7 % 8) as f32, (i % 3) as f32];
        splats.opacity[i] = (i % 13) as f32 * -0.2;
    }
    let bounds = samples.append(&splats, &cancel).unwrap();
    let input: Vec<_> = (0..splats.len() as u32).collect();
    for target in [1, 32, 133, 360] {
        let expected = super::super::select(&splats, &input, target);
        let mut materialized = Splats::with_capacity(3, target);
        for i in expected {
            materialized.push_from(&splats, i as usize, 0.0);
        }
        assert_eq!(samples.select(bounds, splats.len() as u64, target, 3, &cancel).unwrap(), materialized);
    }
}
