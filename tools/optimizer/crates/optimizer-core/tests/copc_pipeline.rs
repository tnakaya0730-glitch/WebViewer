#![cfg(feature = "copc")]

mod common;

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use common::*;
use optimizer_core::copc::{self, CopcOptions, NodeKey, copc_from_bytes, decode_copc, read_copc};
use optimizer_core::{CancelToken, OptimizeContext, OptimizeProgress, OptimizerError, Pipeline, ProgressReporter, Stage};

const WKT: &str = "PROJCS[\"WGS 84 / UTM zone 54N\",GEOGCS[\"WGS 84\"],UNIT[\"metre\",1]]";

fn ctx() -> OptimizeContext {
    OptimizeContext::new(Pipeline::Copc)
}

fn u16_at(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
fn u64_at(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}
fn text_at(b: &[u8], at: usize, len: usize) -> String {
    String::from_utf8_lossy(&b[at..at + len]).trim_end_matches('\0').to_string()
}

fn sorted_records(records: &[u8], len: usize) -> Vec<Vec<u8>> {
    let mut rows: Vec<Vec<u8>> = records.chunks_exact(len).map(<[u8]>::to_vec).collect();
    rows.sort();
    rows
}

/// Validates every byte-level and octree invariant of the COPC contract.
fn validate(out: &[u8], expected: &[u8], pdrf: u8, len: usize) -> (copc::CopcInfo, Vec<(copc::HierarchyEntry, Vec<u8>)>) {
    let count = (expected.len() / len) as u64;
    // Public header.
    assert_eq!(&out[0..4], b"LASF");
    assert_eq!((out[24], out[25]), (1, 4));
    assert_eq!(u16_at(out, 94), 375);
    assert_ne!(u16_at(out, 6) & 1 << 4, 0, "WKT global encoding bit");
    let point_offset = u32_at(out, 96) as usize;
    assert!(point_offset >= 589);
    assert_eq!(out[104], pdrf | 0x80);
    assert_eq!(u16_at(out, 105) as usize, len);
    assert!(len >= base_len(pdrf));
    assert_eq!(u32_at(out, 107), 0, "legacy point count");
    assert!(out[111..131].iter().all(|&b| b == 0), "legacy by-return counts");
    assert_eq!(u64_at(out, 247), count);
    // VLR 1 = COPC info, VLR 2 = LASzip.
    assert_eq!(text_at(out, 377, 16), "copc");
    assert_eq!(u16_at(out, 393), 1);
    assert_eq!(u16_at(out, 395), 160);
    assert_eq!(text_at(out, 591, 16), "laszip encoded");
    assert_eq!(u16_at(out, 607), 22204);
    let laz = &out[643..643 + u16_at(out, 609) as usize];
    assert_eq!(u16_at(laz, 0), 3, "compressor 3 (LayeredChunked)");
    assert_eq!(u32_at(laz, 12), u32::MAX, "variable chunk size");
    let items = u16_at(laz, 32) as usize;
    for i in 0..items {
        assert_eq!(u16_at(laz, 34 + i * 6 + 4), 3, "LAZ item version 3");
    }
    let info = read_copc(out).unwrap();
    assert!(info.laz_items.iter().all(|&(_, _, v)| v == 3));
    assert_eq!(info.laz_chunk_size, u32::MAX);
    // EVLR.
    let evlr = u64_at(out, 235) as usize;
    assert_eq!(u32_at(out, 243), 1);
    assert_eq!(text_at(out, evlr + 2, 16), "copc");
    assert_eq!(u16_at(out, evlr + 18), 1000);
    assert_eq!(info.root_hier_offset as usize, evlr + 60);
    assert_eq!(info.root_hier_size as usize, info.entries.len() * 32);
    assert_eq!(evlr + 60 + info.entries.len() * 32, out.len());
    // Chunk table offset and contiguous chunks.
    let table = u64_at(out, point_offset) as usize;
    assert_eq!(info.entries[0].offset as usize, point_offset + 8);
    for pair in info.entries.windows(2) {
        assert_eq!(pair[0].offset + pair[0].byte_size as u64, pair[1].offset);
    }
    let last = info.entries.last().unwrap();
    assert_eq!(last.offset as usize + last.byte_size as usize, table);
    // Hierarchy: no duplicates, no empty nodes, parents exist, sum == header count.
    let keys: HashSet<NodeKey> = info.entries.iter().map(|e| e.key).collect();
    assert_eq!(keys.len(), info.entries.len(), "duplicate hierarchy keys");
    let mut sum = 0u64;
    for e in &info.entries {
        assert!(e.point_count > 0 && e.byte_size > 0, "empty node {:?}", e.key);
        assert!(e.key.d >= 0 && e.key.d <= 31);
        let side = 1i64 << e.key.d;
        for v in [e.key.x, e.key.y, e.key.z] {
            assert!((v as i64) >= 0 && (v as i64) < side);
        }
        if e.key.d > 0 {
            let parent = NodeKey { d: e.key.d - 1, x: e.key.x >> 1, y: e.key.y >> 1, z: e.key.z >> 1 };
            assert!(keys.contains(&parent), "orphan node {:?}", e.key);
        }
        sum += e.point_count as u64;
    }
    assert_eq!(sum, count);
    assert!((info.spacing - 2.0 * info.halfsize / 128.0).abs() < 1e-12);
    // Decode and check point membership against copcBounds (half-open).
    let (info2, nodes) = decode_copc(out).unwrap();
    let cube = copc::Cube { center: info2.center, halfsize: info2.halfsize };
    let (root_min, root_max) = cube.bounds(NodeKey::ROOT);
    let mut all = Vec::new();
    for (entry, records) in &nodes {
        let (min, max) = cube.bounds(entry.key);
        for r in records.chunks_exact(len) {
            for axis in 0..3 {
                let raw = i32::from_le_bytes(r[axis * 4..axis * 4 + 4].try_into().unwrap());
                let p = raw as f64 * info2.scale[axis] + info2.offset[axis];
                assert!(p >= root_min[axis] && p <= root_max[axis], "outside root cube");
                assert!(p >= min[axis], "below node {:?}", entry.key);
                assert!(p < max[axis] || max[axis] >= root_max[axis], "not half-open in node {:?}", entry.key);
            }
        }
        all.extend_from_slice(records);
    }
    assert_eq!(sorted_records(&all, len), sorted_records(expected, len), "every point exactly once");
    (info2, nodes)
}

fn lazperf_check(name: &str, info: &copc::CopcInfo, out: &[u8], nodes: &[(copc::HierarchyEntry, Vec<u8>)]) {
    let chunks: Vec<LazPerfChunk> = nodes
        .iter()
        .map(|(e, _)| LazPerfChunk {
            compressed: out[e.offset as usize..e.offset as usize + e.byte_size as usize].to_vec(),
            pdrf: info.point_format,
            record_length: info.record_length as usize,
            count: e.point_count as usize,
        })
        .collect();
    if let Some((summary, decoded)) = lazperf_decode(name, &chunks) {
        assert!(summary.contains("\"lazPerfVersion\":\"0.0.7\""), "{summary}");
        for (i, (got, (_, want))) in decoded.iter().zip(nodes).enumerate() {
            assert!(got == want, "laz-perf decode of node {i} differs");
        }
        eprintln!("{name}: laz-perf@0.0.7 decoded {} COPC chunks byte-identically ({summary})", chunks.len());
    }
}

#[test]
fn pdrf_6_7_8_with_extra_bytes_round_trip_and_decode_in_lazperf() {
    for pdrf in [6u8, 7, 8] {
        let extra = 3;
        let records = records_14(pdrf, extra, 40_000, 100 + pdrf as u64, true);
        let mut eb = vec![0u8; 192];
        eb[2] = 0; // undocumented extra bytes, 3 of them
        eb[3] = extra as u8;
        let input = las_file(
            4,
            pdrf,
            &records,
            extra,
            &[
                Vlr { user: "LASF_Projection", id: 2112, data: WKT.as_bytes().to_vec() },
                Vlr { user: "LASF_Spec", id: 4, data: eb },
            ],
        );
        let options = CopcOptions { leaf_capacity: 1_500, ..CopcOptions::default() };
        let (out, stats, warnings) = copc_from_bytes(&input, &options, &ctx()).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(stats.point_format, pdrf);
        assert!(stats.nodes > 8 && stats.max_depth >= 2, "{stats:?}");
        let len = base_len(pdrf) + extra;
        let (info, nodes) = validate(&out, &records, pdrf, len);
        assert_eq!(info.wkt.as_deref(), Some(WKT));
        assert_eq!(info.vlr_count, 4);
        lazperf_check(&format!("copc-pdrf{pdrf}"), &info, &out, &nodes);
        let (again, _, _) = copc_from_bytes(&input, &options, &ctx()).unwrap();
        assert!(again == out, "output must be deterministic");
    }
}

#[test]
fn laz_input_matches_las_input() {
    let records = records_14(7, 2, 12_345, 9, true);
    let las = las_file(4, 7, &records, 2, &[]);
    let laz = laz_file(7, &records, 2);
    let options = CopcOptions { leaf_capacity: 2_000, ..CopcOptions::default() };
    let (from_las, _, _) = copc_from_bytes(&las, &options, &ctx()).unwrap();
    let (from_laz, _, _) = copc_from_bytes(&laz, &options, &ctx()).unwrap();
    validate(&from_laz, &records, 7, 38);
    // Only the header GUID/creation fields could differ; point data must be identical.
    assert_eq!(from_las[375..], from_laz[375..]);
}

#[test]
fn legacy_formats_are_normalized_to_6_and_7() {
    for (pdrf, target) in [(0u8, 6u8), (1, 6), (2, 7), (3, 7)] {
        let records = records_legacy(pdrf, 1, 3_000, 40 + pdrf as u64);
        let input =
            las_file(2, pdrf, &records, 1, &[Vlr { user: "LASF_Projection", id: 34735, data: vec![1, 0, 1, 0, 0, 0, 0, 0] }]);
        let (out, stats, warnings) =
            copc_from_bytes(&input, &CopcOptions { leaf_capacity: 500, ..Default::default() }, &ctx()).unwrap();
        assert_eq!(stats.point_format, target);
        assert_eq!(stats.source_format, pdrf);
        assert!(warnings.iter().any(|w| w.contains("GeoTIFF")), "{warnings:?}");
        let len = base_len(target) + 1;
        let (_, nodes) = decode_copc(&out).unwrap();
        let mut decoded: Vec<u8> = nodes.into_iter().flat_map(|(_, r)| r).collect();
        assert_eq!(decoded.len(), 3_000 * len);
        // Map every input record to its expected PDRF 6/7 form and compare as multisets.
        let in_len = base_len(pdrf) + 1;
        let mut expected = Vec::new();
        for src in records.chunks_exact(in_len) {
            let mut r = vec![0u8; len];
            r[0..14].copy_from_slice(&src[0..14]);
            r[14] = (src[14] & 7) | ((src[14] >> 3) & 7) << 4;
            r[15] = (src[15] >> 5) | (src[14] & 0xC0);
            r[16] = src[15] & 0x1F;
            r[17] = src[17];
            let angle = ((src[16] as i8 as f64) / 0.006).round() as i16;
            r[18..20].copy_from_slice(&angle.to_le_bytes());
            r[20..22].copy_from_slice(&src[18..20]);
            let gps = if pdrf == 1 || pdrf == 3 { f64::from_le_bytes(src[20..28].try_into().unwrap()) } else { 0.0 };
            r[22..30].copy_from_slice(&gps.to_le_bytes());
            if target == 7 {
                let at = if pdrf == 2 { 20 } else { 28 };
                for c in 0..3 {
                    let v = u16::from_le_bytes([src[at + 2 * c], src[at + 2 * c + 1]]) * 257;
                    r[30 + 2 * c..32 + 2 * c].copy_from_slice(&v.to_le_bytes());
                }
            }
            r[len - 1] = src[in_len - 1];
            expected.extend_from_slice(&r);
        }
        assert!(target == 6 || stats.rgb_scaled_8_to_16);
        assert_eq!(sorted_records(&decoded, len), sorted_records(&expected, len), "PDRF {pdrf}");
        decoded.clear();
    }
}

#[test]
fn sixteen_bit_color_is_not_rescaled_and_eight_bit_is() {
    let wide = records_14(7, 0, 500, 1, true);
    let narrow = records_14(7, 0, 500, 1, false);
    let (_, stats, _) = copc_from_bytes(&las_file(4, 7, &wide, 0, &[]), &CopcOptions::default(), &ctx()).unwrap();
    assert!(!stats.rgb_scaled_8_to_16);
    let (out, stats, _) = copc_from_bytes(&las_file(4, 7, &narrow, 0, &[]), &CopcOptions::default(), &ctx()).unwrap();
    assert!(stats.rgb_scaled_8_to_16);
    let (_, nodes) = decode_copc(&out).unwrap();
    let max = nodes.iter().flat_map(|(_, r)| r.chunks_exact(36).map(|p| u16::from_le_bytes([p[30], p[31]]))).max().unwrap();
    assert!(max > 255 && max % 257 == 0);
}

#[test]
fn unsupported_formats_and_limits_are_rejected_cleanly() {
    for pdrf in [4u8, 5, 9, 10] {
        let input = las_file(4, pdrf, &vec![0u8; base_len(pdrf) * 2], 0, &[]);
        let error = copc_from_bytes(&input, &CopcOptions::default(), &ctx()).unwrap_err();
        assert!(matches!(error, OptimizerError::UnsupportedInput(_)), "{error}");
    }
    let records = records_14(6, 0, 100, 3, true);
    let input = las_file(4, 6, &records, 0, &[]);
    let error = copc_from_bytes(&input, &CopcOptions { max_points: Some(99), ..Default::default() }, &ctx()).unwrap_err();
    assert!(matches!(error, OptimizerError::TooLarge(_)));
    assert!(matches!(
        copc_from_bytes(b"not a las file at all", &CopcOptions::default(), &ctx()),
        Err(OptimizerError::InvalidInput(_))
    ));
}

#[test]
fn coincident_points_stop_at_depth_31_without_losing_points() {
    let mut records = records_14(6, 0, 4_000, 5, true);
    for r in records.chunks_exact_mut(30) {
        r[0..12].copy_from_slice(&[1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]);
    }
    let input = las_file(4, 6, &records, 0, &[]);
    let (out, stats, _) = copc_from_bytes(&input, &CopcOptions { leaf_capacity: 10, ..Default::default() }, &ctx()).unwrap();
    assert_eq!(stats.max_depth, 31);
    validate(&out, &records, 6, 30);
    let out_of_core = CopcOptions { force_out_of_core: true, leaf_capacity: 10, ..Default::default() };
    let (disk, stats, _) = copc_from_bytes(&input, &out_of_core, &ctx()).unwrap();
    assert_eq!(stats.max_depth, 31);
    assert_same_nodes(&out, &disk);
    let capped = CopcOptions { bucket_cap_override: Some(600), ..out_of_core };
    let error = copc_from_bytes(&input, &capped, &ctx()).unwrap_err();
    assert!(matches!(error, OptimizerError::TooLarge(_)) && error.to_string().contains("cannot make progress"), "{error}");
}

fn assert_same_nodes(fast: &[u8], spilled: &[u8]) {
    let (a_info, a) = decode_copc(fast).unwrap();
    let (b_info, b) = decode_copc(spilled).unwrap();
    assert_eq!(a_info.point_count, b_info.point_count);
    assert_eq!(a_info.gps_range, b_info.gps_range);
    assert_eq!(a_info.min, b_info.min);
    assert_eq!(a_info.max, b_info.max);
    assert_eq!(&fast[255..375], &spilled[255..375], "return histogram");
    let as_map = |nodes: Vec<copc::DecodedNode>| -> BTreeMap<_, _> {
        nodes.into_iter().map(|(entry, records)| (entry.key, records)).collect()
    };
    let a = as_map(a);
    let b = as_map(b);
    assert_eq!(a.keys().collect::<Vec<_>>(), b.keys().collect::<Vec<_>>());
    for (key, records) in &a {
        assert_eq!(records, &b[key], "record sequence in {key:?}");
    }
    let checksum = |nodes: &BTreeMap<NodeKey, Vec<u8>>| {
        nodes
            .values()
            .flat_map(|bytes| bytes.chunks_exact(a_info.record_length as usize))
            .map(|record| u64::from(crc32fast::hash(record)))
            .fold(0, u64::wrapping_add)
    };
    assert_eq!(checksum(&a), checksum(&b), "global multiset checksum");
}

#[test]
fn out_of_core_is_node_identical_for_las_and_laz_with_global_color_scaling() {
    let dir = scratch("out-of-core-equivalence");
    let fast = CopcOptions { leaf_capacity: 18, ..Default::default() };
    let disk = CopcOptions { force_out_of_core: true, temp_dir: Some(dir.clone()), ..fast.clone() };
    for (format, wide) in [(2, false), (3, false), (7, false), (8, false), (8, true)] {
        let extra = 2;
        let mut records = if format >= 6 {
            records_14(format, extra, 5_000, u64::from(format), false)
        } else {
            records_legacy(format, extra, 5_000, u64::from(format))
        };
        if wide {
            // NIR alone on the last record vetoes scaling for the entire input.
            let nir = records.len() - extra - 2;
            records[nir..nir + 2].copy_from_slice(&1024u16.to_le_bytes());
        }
        for (suffix, input) in [("las", las_file(4, format, &records, extra, &[])), ("laz", laz_file(format, &records, extra))] {
            let input_path = dir.join(format!("in-{format}-{wide}.{suffix}"));
            let fast_path = dir.join("fast.copc.laz");
            let disk_path = dir.join("disk.copc.laz");
            std::fs::write(&input_path, input).unwrap();
            let a = copc::convert(&input_path, &fast_path, &fast, &ctx()).unwrap();
            let b = copc::convert(&input_path, &disk_path, &disk, &ctx()).unwrap();
            assert_eq!(a.details["mode"], "in-memory");
            assert_eq!(b.details["mode"], "out-of-core");
            assert_eq!(b.details["rgbScaled8To16"], !wide);
            assert_same_nodes(&std::fs::read(&fast_path).unwrap(), &std::fs::read(&disk_path).unwrap());
            std::fs::remove_file(fast_path).unwrap();
            std::fs::remove_file(disk_path).unwrap();
        }
    }
    assert!(!std::fs::read_dir(&dir).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().contains("scratch")));
    std::fs::remove_dir_all(dir).unwrap();
}

fn clustered_las() -> Vec<u8> {
    let mut records = records_14(7, 0, 5_002, 73, false);
    for (i, record) in records.chunks_exact_mut(36).enumerate() {
        let point = match i {
            0 => [-1_000_000; 3],
            1 => [1_000_000; 3],
            _ => [-990_000 + (i % 79) as i32 * 33, -990_000 + (i / 79) as i32 * 41, -989_000 + (i % 11) as i32 * 71],
        };
        for (axis, value) in point.into_iter().enumerate() {
            record[axis * 4..axis * 4 + 4].copy_from_slice(&value.to_le_bytes());
        }
    }
    las_file(4, 7, &records, 0, &[])
}

#[test]
fn recursive_spill_preserves_nodes_and_writes_closed_hierarchy_pages() {
    let input = clustered_las();
    let fast = CopcOptions { leaf_capacity: 12, ..Default::default() };
    let disk = CopcOptions { bucket_cap_override: Some(1_800), hierarchy_page_limit: Some(8), ..fast.clone() };
    let (a, _, _) = copc_from_bytes(&input, &fast, &ctx()).unwrap();
    let (b, stats, _) = copc_from_bytes(&input, &disk, &ctx()).unwrap();
    assert_eq!(stats.mode, "out-of-core");
    assert!(stats.max_depth > 3);
    assert_same_nodes(&a, &b);
    let info = read_copc(&b).unwrap();
    let evlr_len = u64_at(&b, info.evlr_start as usize + 20);
    assert_eq!(info.root_hier_offset, info.evlr_start + 60);
    assert!(info.root_hier_size < evlr_len);
    assert_eq!(info.root_hier_offset + evlr_len, b.len() as u64);
    let parse_key = |entry: &[u8]| [0, 4, 8, 12].map(|at| u32_at(entry, at) as i32);
    let mut pending = vec![([0; 4], info.root_hier_offset, info.root_hier_size)];
    let mut data = HashSet::new();
    let mut ranges = Vec::new();
    while let Some((root, offset, size)) = pending.pop() {
        assert!(offset >= info.root_hier_offset && offset + size <= b.len() as u64);
        ranges.push(offset..offset + size);
        let page = &b[offset as usize..(offset + size) as usize];
        assert_eq!(parse_key(page), root, "page root is first");
        assert!(u32_at(page, 28) as i32 > 0);
        for entry in page.chunks_exact(32) {
            let key = parse_key(entry);
            let delta = key[0] - root[0];
            assert!(delta >= 0 && (1..4).all(|axis| key[axis] >> delta == root[axis]), "subtree closure");
            let address = u64_at(entry, 16);
            let size = u64::from(u32_at(entry, 24));
            let count = u32_at(entry, 28) as i32;
            if count == -1 {
                assert!(delta > 0);
                pending.push((key, address, size));
            } else {
                assert!(data.insert(key), "duplicate data key");
                assert!(address >= u64::from(info.point_offset) + 8 && address + size <= info.evlr_start);
            }
        }
    }
    ranges.sort_unstable_by_key(|range| range.start);
    assert!(ranges.windows(2).all(|pair| pair[0].end == pair[1].start));
    assert_eq!(data.len(), info.entries.len());
    let dir = scratch("ranged-hierarchy");
    let path = dir.join("hierarchy.copc.laz");
    std::fs::write(&path, &b).unwrap();
    let mut decoded_count = 0;
    let ranged = copc::decode_copc_from_file(&path, |entry, bytes| {
        assert_eq!(bytes.len(), entry.point_count as usize * 36);
        decoded_count += entry.point_count as u64;
        Ok(())
    })
    .unwrap();
    assert_eq!(copc::read_copc_from_file(&path).unwrap().root_hier_size, info.root_hier_size);
    assert_eq!(decoded_count, ranged.point_count);
    let mut large_count = b;
    let billion_count = u64::from(u32::MAX) + 1;
    large_count[247..255].copy_from_slice(&billion_count.to_le_bytes());
    assert_eq!(read_copc(&large_count).unwrap().point_count, billion_count);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cancellation_during_each_out_of_core_pass_removes_scratch_and_partial() {
    let dir = scratch("out-of-core-cancel");
    let temp = dir.join("scratch-parent");
    let input = dir.join("in.las");
    let output = dir.join("out.copc.laz");
    std::fs::write(&input, las_file(4, 7, &records_14(7, 0, 131_079, 23, false), 0, &[])).unwrap();
    let options = CopcOptions { force_out_of_core: true, leaf_capacity: 500, temp_dir: Some(temp.clone()), ..Default::default() };
    for stage in [Stage::Read, Stage::Index, Stage::Encode] {
        let cancel = CancelToken::new();
        let token = cancel.clone();
        let progress = ProgressReporter::new(
            Pipeline::Copc,
            Arc::new(move |event: &OptimizeProgress| {
                if event.stage == stage && event.done > 0 {
                    token.cancel();
                }
            }),
        );
        let context = OptimizeContext { cancel, progress, force: false };
        assert!(matches!(copc::convert(&input, &output, &options, &context), Err(OptimizerError::Cancelled)));
        assert_eq!(std::fs::read_dir(&temp).unwrap().count(), 0, "{stage:?}");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "{stage:?}");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn hierarchy_nodes_sum_and_depth_histogram() {
    let records = records_14(8, 0, 25_000, 77, true);
    let input = las_file(4, 8, &records, 0, &[]);
    let (out, _, _) = copc_from_bytes(&input, &CopcOptions { leaf_capacity: 800, ..Default::default() }, &ctx()).unwrap();
    let info = read_copc(&out).unwrap();
    let mut per_depth = BTreeMap::new();
    for e in &info.entries {
        *per_depth.entry(e.key.d).or_insert(0u64) += e.point_count as u64;
    }
    assert_eq!(per_depth.values().sum::<u64>(), 25_000);
    assert!(per_depth.len() >= 3);
}

#[test]
fn cancelled_conversion_leaves_no_partial_output() {
    let dir = scratch("copc-cancel");
    let input = dir.join("in.las");
    std::fs::write(&input, las_file(4, 6, &records_14(6, 0, 20_000, 1, true), 0, &[])).unwrap();
    let output = dir.join("out.copc.laz");
    let cancel = CancelToken::new();
    cancel.cancel();
    let context = OptimizeContext { cancel, ..OptimizeContext::new(Pipeline::Copc) };
    let error = copc::convert(&input, &output, &CopcOptions::default(), &context).unwrap_err();
    assert!(matches!(error, OptimizerError::Cancelled));
    assert_eq!(error.exit_code(), 130);
    assert!(!output.exists());
    let leftovers: Vec<String> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(leftovers, vec!["in.las".to_string()], "no .partial-<pid> output left behind");
    // A normal run succeeds, then refuses to overwrite without --force.
    let report = copc::convert(&input, &output, &CopcOptions::default(), &ctx()).unwrap();
    assert_eq!(report.items, 20_000);
    assert!(matches!(copc::convert(&input, &output, &CopcOptions::default(), &ctx()), Err(OptimizerError::OutputExists(_))));
    let forced = OptimizeContext { force: true, ..ctx() };
    copc::convert(&input, &output, &CopcOptions::default(), &forced).unwrap();
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
    std::fs::remove_dir_all(dir).unwrap();
}
