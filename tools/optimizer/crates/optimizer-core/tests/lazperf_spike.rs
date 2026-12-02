#![cfg(feature = "copc")]

//! Mandatory spike gate: LAZ v3 layered chunks written by the Rust `laz` crate for
//! PDRF 6/7/8 (with and without Extra Bytes) must decode byte-identically in the
//! `laz-perf@0.0.7` WASM `ChunkDecoder` the WebViewer runtime ships.

mod common;

use common::{LazPerfChunk, lazperf_decode, records_14};
use optimizer_core::copc::{compress_chunk, decompress_chunk, laz_items};

#[test]
fn laz_v3_chunks_decode_identically_in_lazperf_0_0_7() {
    let mut chunks = Vec::new();
    let mut expected = Vec::new();
    for pdrf in [6u8, 7, 8] {
        for extra in [0usize, 1, 5] {
            for (count, seed) in [(1usize, 1u64), (2, 2), (5_000, 3)] {
                let records = records_14(pdrf, extra, count, seed * 31 + pdrf as u64 * 7 + extra as u64, true);
                let items = laz_items(pdrf, extra as u16).unwrap();
                assert!(items.iter().all(|item| item.version() == 3), "items must be LAZ v3");
                let compressed = compress_chunk(&items, &records).unwrap();
                assert_eq!(decompress_chunk(&items, &compressed, count).unwrap(), records, "Rust round trip");
                let record_length = records.len() / count;
                chunks.push(LazPerfChunk { compressed, pdrf, record_length, count });
                expected.push(records);
            }
        }
    }
    let Some((summary, decoded)) = lazperf_decode("spike", &chunks) else { return };
    assert!(summary.contains("\"lazPerfVersion\":\"0.0.7\""), "{summary}");
    for (i, (got, want)) in decoded.iter().zip(&expected).enumerate() {
        let chunk = &chunks[i];
        assert_eq!(got.len(), want.len());
        if got != want {
            let first = got.iter().zip(want).position(|(a, b)| a != b).unwrap();
            panic!(
                "chunk {i} (pdrf {}, len {}, count {}) differs at byte {first} (record {}, field byte {})",
                chunk.pdrf,
                chunk.record_length,
                chunk.count,
                first / chunk.record_length,
                first % chunk.record_length
            );
        }
    }
    eprintln!("laz-perf spike gate passed: {summary}");
}
