#![cfg(feature = "sog")]

mod common;

use std::collections::BTreeMap;

use common::{Rng, scratch};
use optimizer_core::sog::{
    self, SogCoarsenMode, SogMode, SogOptions, Splats, build_lod_tree, decode_webp, encode_bundle, encode_streamed, read_ply,
    write_ply,
};
use optimizer_core::zip_store::read_store_zip;
use optimizer_core::{CancelToken, OptimizeContext, OptimizerError, Pipeline};
use serde_json::Value;

fn ctx() -> OptimizeContext {
    OptimizeContext::new(Pipeline::Sog)
}

fn synthetic(n: usize, coefficients: usize, seed: u64) -> Splats {
    let mut rng = Rng(seed);
    let mut s = Splats { coefficients, ..Splats::default() };
    for i in 0..n {
        let cluster = (i % 7) as f32;
        let g = |rng: &mut Rng| (rng.unit() as f32 - 0.5) * 4.0;
        s.position.push([cluster * 10.0 + g(&mut rng), -cluster * 3.0 + g(&mut rng), 50.0 + g(&mut rng)]);
        s.scale.push([-4.0 + rng.unit() as f32 * 3.0, -4.0 + rng.unit() as f32 * 3.0, -5.0 + rng.unit() as f32 * 3.0]);
        s.rotation.push([rng.unit() as f32 - 0.5, rng.unit() as f32 - 0.5, rng.unit() as f32 - 0.5, rng.unit() as f32 - 0.5]);
        s.dc.push([rng.unit() as f32 * 2.0 - 1.0, rng.unit() as f32 * 2.0 - 1.0, rng.unit() as f32 * 2.0 - 1.0]);
        s.opacity.push(rng.unit() as f32 * 8.0 - 4.0);
        for _ in 0..coefficients * 3 {
            s.rest.push((rng.unit() as f32 - 0.5) * 0.5);
        }
    }
    s
}

struct Decoded {
    meta: Value,
    planes: BTreeMap<String, (usize, usize, Vec<u8>)>,
}

fn decode(files: &[(String, Vec<u8>)]) -> Decoded {
    let meta: Value = serde_json::from_slice(&files.iter().find(|(n, _)| n == "meta.json").unwrap().1).unwrap();
    let planes = files.iter().filter(|(n, _)| n.ends_with(".webp")).map(|(n, d)| (n.clone(), decode_webp(d).unwrap())).collect();
    Decoded { meta, planes }
}

/// Reproduces `sogLoader.ts` decoding and compares with the source splats.
fn check_against_source(decoded: &Decoded, source: &Splats) {
    let meta = &decoded.meta;
    let n = source.len();
    assert_eq!(meta["version"], 2);
    assert_eq!(meta["count"].as_u64().unwrap() as usize, n);
    let plane = |name: &str| &decoded.planes[name];
    let (w, h, _) = plane("means_l.webp");
    assert!(w * h >= n && *w <= 16384 && *h <= 16384);
    for name in ["means_u.webp", "scales.webp", "quats.webp", "sh0.webp"] {
        assert_eq!((plane(name).0, plane(name).1), (*w, *h), "{name} dimensions");
    }
    let mins: Vec<f64> = meta["means"]["mins"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    let maxs: Vec<f64> = meta["means"]["maxs"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    let scales: Vec<f64> = meta["scales"]["codebook"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    let sh0: Vec<f64> = meta["sh0"]["codebook"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    assert_eq!((scales.len(), sh0.len()), (256, 256));
    let (low, high, sc, q, s0) = (
        &plane("means_l.webp").2,
        &plane("means_u.webp").2,
        &plane("scales.webp").2,
        &plane("quats.webp").2,
        &plane("sh0.webp").2,
    );
    let mut scale_error = 0.0;
    for i in 0..n {
        let p = i * 4;
        for name in ["means_l.webp", "means_u.webp", "scales.webp"] {
            assert_eq!(plane(name).2[p + 3], 255, "non-alpha plane {name} has A=255");
        }
        for c in 0..3 {
            let fraction = ((high[p + c] as u32) << 8 | low[p + c] as u32) as f64 / 65535.0;
            let v = mins[c] * (1.0 - fraction) + maxs[c] * fraction;
            let pos = v.signum() * v.abs().exp_m1();
            let step = (maxs[c] - mins[c]) / 65535.0 * (1.0 + pos.abs());
            assert!((pos - source.position[i][c] as f64).abs() <= step + 1e-5, "position {i}/{c}");
            scale_error += (scales[sc[p + c] as usize] - source.scale[i][c] as f64).abs();
        }
        // smallest-three quaternion
        let omitted = q[p + 3] as i32 - 252;
        assert!((0..4).contains(&omitted));
        let mut wxyz = [0f64; 4];
        let mut slot = 0;
        let mut sum = 0.0;
        for (k, value) in wxyz.iter_mut().enumerate() {
            if k as i32 == omitted {
                continue;
            }
            *value = (q[p + slot] as f64 / 255.0 - 0.5) * std::f64::consts::SQRT_2;
            sum += *value * *value;
            slot += 1;
        }
        wxyz[omitted as usize] = (1.0 - sum).max(0.0).sqrt();
        let r = source.rotation[i];
        let len = r.iter().map(|&c| (c as f64).powi(2)).sum::<f64>().sqrt();
        let dot: f64 = (0..4).map(|k| wxyz[k] * r[k] as f64 / len).sum();
        assert!(dot.abs() > 0.999, "quaternion {i}: dot {dot}");
        let alpha = (1.0 / (1.0 + (-(source.opacity[i] as f64)).exp()) * 255.0).round() as u8;
        assert_eq!(s0[p + 3], alpha, "sh0 alpha = sigmoid(opacity)");
        for c in 0..3 {
            assert!((sh0[s0[p + c] as usize] - source.dc[i][c] as f64).abs() < 0.02, "raw f_dc codebook");
        }
    }
    assert!(scale_error / ((3 * n) as f64) < 0.01, "mean scale codebook error");
    if source.coefficients > 0 {
        let sh = &meta["shN"];
        let count = sh["count"].as_u64().unwrap() as usize;
        assert!(count <= 65535);
        assert_eq!(sh["bands"].as_u64().unwrap() as usize, source.bands());
        let (pw, ph, palette) = plane("shN_centroids.webp");
        assert_eq!((*pw, *ph), (64 * source.coefficients, count.div_ceil(64)));
        let (lw, lh, labels) = plane("shN_labels.webp");
        assert_eq!((lw, lh), (w, h));
        let codebook: Vec<f64> = sh["codebook"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
        assert!(palette.chunks_exact(4).all(|px| px[3] == 255));
        let mut error = 0.0;
        for i in 0..n {
            let p = i * 4;
            assert_eq!((labels[p + 2], labels[p + 3]), (0, 255));
            let label = labels[p] as usize | (labels[p + 1] as usize) << 8;
            assert!(label < count);
            for k in 0..source.coefficients {
                for c in 0..3 {
                    let at = label * source.coefficients * 4 + k * 4 + c;
                    let value = codebook[palette[at] as usize];
                    error += (value - source.rest[i * source.coefficients * 3 + c * source.coefficients + k] as f64).abs();
                }
            }
        }
        let mean = error / (n * source.coefficients * 3) as f64;
        assert!(mean < 0.01, "SH reconstruction error {mean}");
    }
}

#[test]
fn bundle_matches_the_loader_formula_with_and_without_sh() {
    for coefficients in [0usize, 3, 15] {
        let splats = synthetic(3_000, coefficients, 7 + coefficients as u64);
        let zip = encode_bundle(&splats, &SogOptions::default()).unwrap();
        // Store-only ZIP: method 0, flags 0, fixed DOS date.
        assert_eq!(u16::from_le_bytes([zip[6], zip[7]]), 0);
        assert_eq!(u16::from_le_bytes([zip[8], zip[9]]), 0);
        assert_eq!(u16::from_le_bytes([zip[12], zip[13]]), 0x21);
        let files = read_store_zip(&zip).unwrap();
        assert_eq!(files[0].0, "meta.json");
        let names: Vec<&str> = files.iter().map(|(n, _)| n.as_str()).collect();
        let mut expected = vec!["meta.json", "means_l.webp", "means_u.webp", "scales.webp", "quats.webp", "sh0.webp"];
        if coefficients > 0 {
            expected.extend(["shN_centroids.webp", "shN_labels.webp"]);
        }
        assert_eq!(names, expected);
        for (_, data) in files.iter().skip(1) {
            assert_eq!(&data[12..16], b"VP8L");
        }
        check_against_source(&decode(&files), &splats);
        assert!(encode_bundle(&splats, &SogOptions::default()).unwrap() == zip, "deterministic bundle");
    }
}

#[test]
fn ply_round_trip_drops_non_finite_and_keeps_axes() {
    let mut splats = synthetic(100, 8, 3);
    let bytes = write_ply(&splats);
    let (back, dropped) = read_ply(&bytes).unwrap();
    assert_eq!(dropped, 0);
    assert_eq!(back, splats);
    splats.position[5][1] = f32::NAN;
    splats.rest[9 * 24 + 1] = f32::INFINITY; // splat 9
    let (back, dropped) = read_ply(&write_ply(&splats)).unwrap();
    assert_eq!((back.len(), dropped), (98, 2));
    assert_eq!(back.position[0], splats.position[0], "no axis flip");
    assert!(matches!(read_ply(b"ply\nformat ascii 1.0\nend_header\n"), Err(OptimizerError::UnsupportedInput(_))));
}

fn node_count(node: &Value) -> u64 {
    node["lods"].as_object().unwrap().values().map(|l| l["count"].as_u64().unwrap()).sum()
}

#[test]
fn streamed_lod_tree_is_hierarchical_replace() {
    let splats = synthetic(20_000, 3, 11);
    let options = SogOptions {
        mode: SogMode::Streamed,
        coarsen: SogCoarsenMode::Subsample,
        min_node_splats: 300,
        max_file_splats: 6_000,
        ..SogOptions::default()
    };
    let out = encode_streamed(&splats, &options, &ctx()).unwrap();
    let meta = &out.lod_meta;
    assert_eq!(meta["version"], 1);
    assert_eq!(meta["hierarchical"], true);
    assert!(meta.get("environment").is_none());
    let lod_levels = meta["lodLevels"].as_u64().unwrap();
    let filenames: Vec<String> = meta["filenames"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect();
    assert!(filenames.len() > 1);
    let files: BTreeMap<&str, &Vec<u8>> = out.files.iter().map(|(n, d)| (n.as_str(), d)).collect();
    let mut file_counts = Vec::new();
    for name in &filenames {
        assert!(name.ends_with("/meta.json") && !name.contains(".sog"));
        let chunk: Value = serde_json::from_slice(files[name.as_str()]).unwrap();
        file_counts.push(chunk["count"].as_u64().unwrap());
        let dir = name.trim_end_matches("meta.json");
        let entries: Vec<(String, Vec<u8>)> =
            out.files.iter().filter(|(n, _)| n.starts_with(dir)).map(|(n, d)| (n[dir.len()..].to_string(), d.clone())).collect();
        let decoded = decode(&entries);
        assert_eq!(decoded.meta["count"], chunk["count"]);
    }
    let root = &meta["tree"];
    assert_eq!(root["level"].as_u64().unwrap(), lod_levels - 1, "root level = lodLevels - 1");
    let mut ranges: Vec<Vec<(u64, u64)>> = vec![Vec::new(); filenames.len()];
    let mut nodes = 0;
    let mut leaf_total = 0;
    fn walk(node: &Value, depth: usize, nodes: &mut usize, leaf_total: &mut u64, ranges: &mut Vec<Vec<(u64, u64)>>) {
        *nodes += 1;
        assert!(depth <= 64);
        let lods = node["lods"].as_object().unwrap();
        assert_eq!(lods.len(), 1, "one LOD per node");
        let level = node["level"].as_u64().unwrap();
        let (key, range) = lods.iter().next().unwrap();
        assert_eq!(key, &level.to_string());
        let count = range["count"].as_u64().unwrap();
        assert!(count > 0, "no empty nodes");
        ranges[range["file"].as_u64().unwrap() as usize].push((range["offset"].as_u64().unwrap(), count));
        let min: Vec<f64> = node["bound"]["min"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
        let max: Vec<f64> = node["bound"]["max"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
        let children = node["children"].as_array().cloned().unwrap_or_default();
        assert!(children.len() <= 8);
        if children.is_empty() {
            assert_eq!(level, 0, "leaves are level 0");
            *leaf_total += count;
        } else {
            let child_total: u64 = children.iter().map(node_count).sum();
            assert!(count < child_total, "coarse LOD has strictly fewer splats");
            assert_eq!(count, (child_total / 4).max(1));
            for child in &children {
                assert!(child["level"].as_u64().unwrap() < level);
                for c in 0..3 {
                    assert!(child["bound"]["min"][c].as_f64().unwrap() >= min[c]);
                    assert!(child["bound"]["max"][c].as_f64().unwrap() <= max[c]);
                }
                walk(child, depth + 1, nodes, leaf_total, ranges);
            }
        }
    }
    walk(root, 0, &mut nodes, &mut leaf_total, &mut ranges);
    assert_eq!(leaf_total, 20_000, "leaves partition the input exactly once");
    assert_eq!(nodes, out.nodes);
    for (file, mut runs) in ranges.into_iter().enumerate() {
        runs.sort();
        let mut end = 0;
        for (offset, count) in runs {
            assert_eq!(offset, end, "contiguous runs");
            end += count;
        }
        assert_eq!(end, file_counts[file]);
    }
    // Leaves cover each input splat exactly once, coarse LODs come from their own subtree.
    let tree = build_lod_tree(&splats, 1_200, &ctx()).unwrap();
    let mut seen = vec![0u8; 20_000];
    fn leaves(tree: &[sog::LodNode], id: usize, out: &mut Vec<u32>) {
        if tree[id].children.is_empty() {
            out.extend(tree[id].content.iter().map(|&(i, _)| i));
        }
        for &c in &tree[id].children {
            leaves(tree, c, out);
        }
    }
    let mut all = Vec::new();
    leaves(&tree, 0, &mut all);
    for i in all {
        seen[i as usize] += 1;
    }
    assert!(seen.iter().all(|&s| s == 1));
    for (id, node) in tree.iter().enumerate() {
        if node.children.is_empty() {
            continue;
        }
        let mut own = Vec::new();
        leaves(&tree, id, &mut own);
        let own: std::collections::HashSet<u32> = own.into_iter().collect();
        // Each coarse splat stands in for subtree_leaves / target original splats.
        let boost = ((own.len() as f64 / node.content.len() as f64).cbrt()).ln() as f32;
        for &(i, b) in &node.content {
            assert!(own.contains(&i), "coarse splat from outside its subtree");
            assert_eq!(b, boost);
        }
    }
    let again = encode_streamed(&splats, &options, &ctx()).unwrap();
    assert!(again.files == out.files, "deterministic streamed output");
}

#[test]
fn convert_writes_bundle_and_streamed_outputs_atomically() {
    let dir = scratch("sog-convert");
    let input = dir.join("in.ply");
    std::fs::write(&input, write_ply(&synthetic(5_000, 0, 5))).unwrap();
    let bundle = dir.join("out.sog");
    let report = sog::convert(&input, &bundle, &SogOptions::default(), &ctx()).unwrap();
    assert_eq!(report.items, 5_000);
    assert!(read_store_zip(&std::fs::read(&bundle).unwrap()).is_ok());
    assert!(matches!(sog::convert(&input, &bundle, &SogOptions::default(), &ctx()), Err(OptimizerError::OutputExists(_))));
    let streamed = dir.join("streamed");
    let options = SogOptions { mode: SogMode::Streamed, min_node_splats: 200, ..SogOptions::default() };
    let report = sog::convert(&input, &streamed, &options, &ctx()).unwrap();
    assert!(report.nodes > 1);
    let meta: Value = serde_json::from_slice(&std::fs::read(streamed.join("lod-meta.json")).unwrap()).unwrap();
    for name in meta["filenames"].as_array().unwrap() {
        assert!(streamed.join(name.as_str().unwrap()).exists());
    }
    let cancel = CancelToken::new();
    cancel.cancel();
    let cancelled = OptimizeContext { cancel, force: true, ..ctx() };
    let error = sog::convert(&input, &dir.join("again"), &options, &cancelled).unwrap_err();
    assert!(matches!(error, OptimizerError::Cancelled));
    let leftovers: Vec<String> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(leftovers.iter().all(|n| !n.contains("partial") && n != "again"), "{leftovers:?}");
    std::fs::remove_dir_all(dir).unwrap();
}
