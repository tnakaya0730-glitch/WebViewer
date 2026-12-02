#![allow(dead_code)]
//! Shared fixtures for the integration tests: deterministic synthetic LAS/LAZ inputs,
//! a scratch directory helper and the Node `laz-perf@0.0.7` bridge.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Small deterministic PRNG (SplitMix64).
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    pub fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
}

pub fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("webviewer-opt-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub fn base_len(pdrf: u8) -> usize {
    match pdrf {
        0 => 20,
        1 => 28,
        2 => 26,
        3 => 34,
        4 => 57,
        5 => 63,
        6 => 30,
        7 => 36,
        8 => 38,
        9 => 59,
        10 => 67,
        _ => unreachable!(),
    }
}

/// Synthetic PDRF 6/7/8 records with every field exercised (plus `extra` extra bytes).
pub fn records_14(pdrf: u8, extra: usize, count: usize, seed: u64, sixteen_bit_color: bool) -> Vec<u8> {
    let len = base_len(pdrf) + extra;
    let mut rng = Rng(seed);
    let mut out = vec![0u8; count * len];
    let (mut x, mut y, mut z) = (500_000i32, -200_000i32, 1_000i32);
    for (i, r) in out.chunks_exact_mut(len).enumerate() {
        if rng.below(50) == 0 {
            // occasional jumps exercise the arithmetic coder ranges
            x = rng.below(2_000_000) as i32 - 1_000_000;
            y = rng.below(2_000_000) as i32 - 1_000_000;
        }
        x += rng.below(201) as i32 - 100;
        y += rng.below(201) as i32 - 100;
        z += rng.below(41) as i32 - 20;
        r[0..4].copy_from_slice(&x.to_le_bytes());
        r[4..8].copy_from_slice(&y.to_le_bytes());
        r[8..12].copy_from_slice(&z.to_le_bytes());
        r[12..14].copy_from_slice(&(rng.below(65536) as u16).to_le_bytes());
        let returns = 1 + rng.below(15) as u8;
        let number = 1 + rng.below(returns as u64) as u8;
        r[14] = number | returns << 4;
        r[15] = rng.below(256) as u8; // flags, channel, direction, edge
        r[16] = rng.below(256) as u8;
        r[17] = rng.below(256) as u8;
        r[18..20].copy_from_slice(&((rng.below(60_001) as i32 - 30_000) as i16).to_le_bytes());
        r[20..22].copy_from_slice(&(rng.below(5) as u16).to_le_bytes());
        let gps = 1.0e8 + i as f64 * 0.001 + if rng.below(7) == 0 { rng.unit() } else { 0.0 };
        r[22..30].copy_from_slice(&gps.to_le_bytes());
        let mut at = 30;
        if pdrf >= 7 {
            let fields = if pdrf == 8 { 4 } else { 3 };
            for _ in 0..fields {
                let value = if sixteen_bit_color { rng.below(65536) as u16 } else { rng.below(256) as u16 };
                r[at..at + 2].copy_from_slice(&value.to_le_bytes());
                at += 2;
            }
        }
        for b in &mut r[base_len(pdrf)..] {
            *b = rng.below(256) as u8;
        }
    }
    out
}

/// Synthetic legacy PDRF 0-3 records.
pub fn records_legacy(pdrf: u8, extra: usize, count: usize, seed: u64) -> Vec<u8> {
    let len = base_len(pdrf) + extra;
    let mut rng = Rng(seed);
    let mut out = vec![0u8; count * len];
    for (i, r) in out.chunks_exact_mut(len).enumerate() {
        for axis in 0..3 {
            let v = rng.below(100_000) as i32 - 50_000;
            r[axis * 4..axis * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        r[12..14].copy_from_slice(&(rng.below(65536) as u16).to_le_bytes());
        let returns = 1 + rng.below(7) as u8;
        let number = 1 + rng.below(returns as u64) as u8;
        r[14] = number | returns << 3 | (rng.below(4) as u8) << 6;
        r[15] = rng.below(256) as u8;
        r[16] = (rng.below(181) as i32 - 90) as i8 as u8;
        r[17] = rng.below(256) as u8;
        r[18..20].copy_from_slice(&(rng.below(100) as u16).to_le_bytes());
        let mut at = 20;
        if pdrf == 1 || pdrf == 3 {
            r[20..28].copy_from_slice(&(5.0e5 + i as f64).to_le_bytes());
            at = 28;
        }
        if pdrf == 2 || pdrf == 3 {
            for c in 0..3 {
                r[at + 2 * c..at + 2 * c + 2].copy_from_slice(&(rng.below(256) as u16).to_le_bytes());
            }
        }
        for b in &mut r[base_len(pdrf)..] {
            *b = rng.below(256) as u8;
        }
    }
    out
}

pub struct Vlr<'a> {
    pub user: &'a str,
    pub id: u16,
    pub data: Vec<u8>,
}

/// Writes an uncompressed LAS file (`minor` 2, 3 or 4).
pub fn las_file(minor: u8, pdrf: u8, records: &[u8], extra: usize, vlrs: &[Vlr]) -> Vec<u8> {
    let len = base_len(pdrf) + extra;
    let count = records.len() / len;
    let header_size: usize = match minor {
        2 => 227,
        3 => 235,
        _ => 375,
    };
    let mut vlr_bytes = Vec::new();
    for vlr in vlrs {
        vlr_bytes.extend_from_slice(&0u16.to_le_bytes());
        let mut user = [0u8; 16];
        user[..vlr.user.len()].copy_from_slice(vlr.user.as_bytes());
        vlr_bytes.extend_from_slice(&user);
        vlr_bytes.extend_from_slice(&vlr.id.to_le_bytes());
        vlr_bytes.extend_from_slice(&(vlr.data.len() as u16).to_le_bytes());
        vlr_bytes.extend_from_slice(&[0u8; 32]);
        vlr_bytes.extend_from_slice(&vlr.data);
    }
    let point_offset = header_size + vlr_bytes.len();
    let mut h = vec![0u8; header_size];
    h[0..4].copy_from_slice(b"LASF");
    h[4..6].copy_from_slice(&7u16.to_le_bytes());
    h[24] = 1;
    h[25] = minor;
    h[90..92].copy_from_slice(&100u16.to_le_bytes());
    h[92..94].copy_from_slice(&2024u16.to_le_bytes());
    h[94..96].copy_from_slice(&(header_size as u16).to_le_bytes());
    h[96..100].copy_from_slice(&(point_offset as u32).to_le_bytes());
    h[100..104].copy_from_slice(&(vlrs.len() as u32).to_le_bytes());
    h[104] = pdrf;
    h[105..107].copy_from_slice(&(len as u16).to_le_bytes());
    if pdrf < 6 {
        h[107..111].copy_from_slice(&(count as u32).to_le_bytes());
    }
    for (i, value) in [0.01f64, 0.01, 0.001, 1000.0, -2000.0, 50.0].iter().enumerate() {
        h[131 + 8 * i..139 + 8 * i].copy_from_slice(&value.to_le_bytes());
    }
    if minor >= 4 {
        h[247..255].copy_from_slice(&(count as u64).to_le_bytes());
    }
    let mut out = h;
    out.extend_from_slice(&vlr_bytes);
    out.extend_from_slice(records);
    out
}

/// Writes a LAZ 1.4 file (fixed 50 000-point chunks, laz crate default items) for `pdrf` 6/7/8.
#[cfg(feature = "copc")]
pub fn laz_file(pdrf: u8, records: &[u8], extra: usize) -> Vec<u8> {
    use laz::{LasZipCompressor, LazItemRecordBuilder, LazVlrBuilder};
    let items = LazItemRecordBuilder::default_for_point_format_id(pdrf, extra as u16).unwrap();
    let vlr = LazVlrBuilder::new(items).with_fixed_chunk_size(997).build();
    let mut payload = Vec::new();
    vlr.write_to(&mut payload).unwrap();
    let mut las = las_file(4, pdrf, &[], extra, &[Vlr { user: "laszip encoded", id: 22204, data: payload }]);
    let len = base_len(pdrf) + extra;
    las[104] = pdrf | 0x80;
    las[247..255].copy_from_slice(&((records.len() / len) as u64).to_le_bytes());
    let mut cursor = std::io::Cursor::new(las);
    cursor.set_position(cursor.get_ref().len() as u64);
    let mut compressor = LasZipCompressor::new(cursor, vlr).unwrap();
    compressor.compress_many(records).unwrap();
    compressor.done().unwrap();
    compressor.into_inner().into_inner()
}

/// Repository root (`tools/optimizer/crates/optimizer-core/../../../..`).
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..").canonicalize().unwrap()
}

/// Chunks to decode with laz-perf: `(compressed, pdrf, record_length, count)`.
pub struct LazPerfChunk {
    pub compressed: Vec<u8>,
    pub pdrf: u8,
    pub record_length: usize,
    pub count: usize,
}

/// Decodes chunks with Node + `node_modules/laz-perf` (0.0.7) and returns the raw records.
/// Returns `None` when Node or laz-perf is unavailable and `WEBVIEWER_REQUIRE_NODE` is unset.
pub fn lazperf_decode(name: &str, chunks: &[LazPerfChunk]) -> Option<(String, Vec<Vec<u8>>)> {
    let root = repo_root();
    let lazperf = root.join("node_modules/laz-perf/package.json");
    let node_ok = Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false);
    if !lazperf.exists() || !node_ok {
        assert!(std::env::var_os("WEBVIEWER_REQUIRE_NODE").is_none(), "Node or laz-perf is missing");
        eprintln!("skipping laz-perf cross-check: Node or node_modules/laz-perf missing");
        return None;
    }
    let dir = scratch(&format!("lazperf-{name}"));
    let mut manifest = Vec::new();
    for (i, chunk) in chunks.iter().enumerate() {
        let input = dir.join(format!("chunk{i}.laz"));
        std::fs::write(&input, &chunk.compressed).unwrap();
        manifest.push(serde_json::json!({
            "input": input, "output": dir.join(format!("chunk{i}.raw")),
            "pdrf": chunk.pdrf, "recordLength": chunk.record_length, "count": chunk.count,
        }));
    }
    let manifest_path = dir.join("manifest.json");
    std::fs::write(&manifest_path, serde_json::to_vec(&serde_json::json!({ "chunks": manifest })).unwrap()).unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/lazperf-decode.cjs");
    let output = Command::new("node").arg(script).arg(&manifest_path).output().unwrap();
    assert!(output.status.success(), "laz-perf decode failed: {}", String::from_utf8_lossy(&output.stderr));
    let summary = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let decoded = (0..chunks.len()).map(|i| std::fs::read(dir.join(format!("chunk{i}.raw"))).unwrap()).collect();
    let _ = std::fs::remove_dir_all(dir);
    Some((summary, decoded))
}
