//! 3D Gaussian splat PLY to SOG v2 (`.sog` Store ZIP) or Streamed SOG (`lod-meta.json` v1).
//!
//! The encoding mirrors `packages/core/src/splat/sogLoader.ts` exactly. No axis is flipped:
//! the loader applies the same `diag(1, -1, -1)` it uses for PLY input.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use image_webp::{ColorType, WebPDecoder, WebPEncoder};
#[cfg(not(target_os = "wasi"))]
use rayon::prelude::*;
use serde::Serialize;
use serde_json::{Value, json};

use memory::{MIB, SogMemoryPlan};
use merge::{EMPTY_BOUNDS, extend_bounds};
use ply::PlyFile;

use crate::atomic::{PartialDir, PartialFile, ScratchDir};
use crate::zip_store::StoreZipWriter;
use crate::{CancelToken, OptimizeContext, OptimizeReport, OptimizerError, Pipeline, Result, Stage};

mod chunk_job;
mod legacy;
mod memory;
mod merge;
pub(crate) mod ply;
mod spill;
mod stream;

pub use chunk_job::encode_chunk_job;

/// Largest SOG a single bundle may hold (`MAX_SPLAT_POINTS` in the loader).
pub const MAX_BUNDLE_SPLATS: usize = 3_000_000;
/// Largest texture edge.
pub const MAX_TEXTURE: usize = 16_384;
/// Largest shN palette.
pub const MAX_PALETTE: usize = 65_535;
/// Streamed SOG node and depth limits enforced by `streamedSog.ts`.
pub const MAX_LOD_NODES: usize = 50_000;
pub const MAX_LOD_DEPTH: usize = 64;
/// Default splats per Streamed SOG chunk file: 256 Ki splats decode to about 21 MiB, well inside
/// the 64 MiB decoded-file cache of `sogFileCache.ts`.
pub const DEFAULT_MAX_FILE_SPLATS: usize = 262_144;
/// Clamp of the largest log scale before `exp()` so bounds always stay finite.
const MAX_LOG_SCALE: f32 = 20.0;
/// Records parsed between two cancellation checks.
const CANCEL_STRIDE: usize = 1 << 16;
const SH_COEFFICIENTS: [usize; 4] = [0, 3, 8, 15];

pub(crate) fn sh_bands(coefficients: usize) -> u8 {
    SH_COEFFICIENTS.iter().position(|&n| n == coefficients).unwrap_or(0) as u8
}

fn bad(message: impl Into<String>) -> OptimizerError {
    OptimizerError::InvalidInput(message.into())
}

// ---------------------------------------------------------------------------------------------
// PLY input
// ---------------------------------------------------------------------------------------------

/// Gaussian splats in PLY conventions (log scales, `wxyz` rotation, logit opacity, raw SH).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Splats {
    pub position: Vec<[f32; 3]>,
    pub scale: Vec<[f32; 3]>,
    pub rotation: Vec<[f32; 4]>,
    pub dc: Vec<[f32; 3]>,
    pub opacity: Vec<f32>,
    /// SH coefficients per channel (0, 3, 8 or 15).
    pub coefficients: usize,
    /// `len * 3 * coefficients` values, channel-major per splat (`channel * coefficients + k`).
    pub rest: Vec<f32>,
}

impl Splats {
    pub fn len(&self) -> usize {
        self.position.len()
    }

    pub fn is_empty(&self) -> bool {
        self.position.is_empty()
    }

    pub fn bands(&self) -> usize {
        usize::from(sh_bands(self.coefficients))
    }

    fn rest_of(&self, i: usize) -> &[f32] {
        let d = self.coefficients * 3;
        &self.rest[i * d..(i + 1) * d]
    }

    fn push_from(&mut self, src: &Splats, i: usize, boost: f32) {
        self.position.push(src.position[i]);
        let s = src.scale[i];
        self.scale.push(if boost == 0.0 { s } else { s.map(|v| v + boost) });
        self.rotation.push(src.rotation[i]);
        self.dc.push(src.dc[i]);
        self.opacity.push(src.opacity[i]);
        self.rest.extend_from_slice(src.rest_of(i));
    }

    fn push_record(&mut self, v: &ply::Record) {
        self.position.push([v[0], v[1], v[2]]);
        self.scale.push([v[3], v[4], v[5]]);
        self.rotation.push([v[6], v[7], v[8], v[9]]);
        self.dc.push([v[10], v[11], v[12]]);
        self.opacity.push(v[13]);
        self.rest.extend_from_slice(&v[14..14 + 3 * self.coefficients]);
    }

    fn record(&self, i: usize, v: &mut ply::Record) {
        v[..3].copy_from_slice(&self.position[i]);
        v[3..6].copy_from_slice(&self.scale[i]);
        v[6..10].copy_from_slice(&self.rotation[i]);
        v[10..13].copy_from_slice(&self.dc[i]);
        v[13] = self.opacity[i];
        let rest = self.rest_of(i);
        v[14..14 + rest.len()].copy_from_slice(rest);
    }

    fn extend(&mut self, src: Self) {
        self.position.extend(src.position);
        self.scale.extend(src.scale);
        self.rotation.extend(src.rotation);
        self.dc.extend(src.dc);
        self.opacity.extend(src.opacity);
        self.rest.extend(src.rest);
    }

    fn with_capacity(coefficients: usize, n: usize) -> Splats {
        Splats {
            position: Vec::with_capacity(n),
            scale: Vec::with_capacity(n),
            rotation: Vec::with_capacity(n),
            dc: Vec::with_capacity(n),
            opacity: Vec::with_capacity(n),
            coefficients,
            rest: Vec::with_capacity(n * coefficients * 3),
        }
    }
}

/// Parses a binary little-endian 3DGS PLY. Splats with any non-finite value are dropped.
pub fn read_ply(bytes: &[u8]) -> Result<(Splats, usize)> {
    read_ply_cancellable(bytes, &CancelToken::new())
}

/// [`read_ply`] observing `cancel` every 65 536 records.
pub fn read_ply_cancellable(bytes: &[u8], cancel: &CancelToken) -> Result<(Splats, usize)> {
    ply::read_slice(bytes, cancel)
}

/// Writes splats as a binary little-endian PLY (used by tests and fixtures).
pub fn write_ply(splats: &Splats) -> Vec<u8> {
    let mut names: Vec<String> = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2"].iter().map(|s| s.to_string()).collect();
    names.extend((0..splats.coefficients * 3).map(|i| format!("f_rest_{i}")));
    names.extend(["opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"].iter().map(|s| s.to_string()));
    let mut out = format!("ply\nformat binary_little_endian 1.0\nelement vertex {}\n", splats.len());
    for name in &names {
        out.push_str(&format!("property float {name}\n"));
    }
    out.push_str("end_header\n");
    let mut out = out.into_bytes();
    for i in 0..splats.len() {
        let mut row: Vec<f32> = splats.position[i].to_vec();
        row.extend_from_slice(&splats.dc[i]);
        row.extend_from_slice(splats.rest_of(i));
        row.push(splats.opacity[i]);
        row.extend_from_slice(&splats.scale[i]);
        row.extend_from_slice(&splats.rotation[i]);
        for value in row {
            out.extend_from_slice(&value.to_le_bytes());
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------------------------

/// Lossless (VP8L) RGBA WebP encoding.
pub fn encode_webp(rgba: &[u8], width: usize, height: usize) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    WebPEncoder::new(&mut out)
        .encode(rgba, width as u32, height as u32, ColorType::Rgba8)
        .map_err(|e| OptimizerError::Encode(format!("WebP: {e}")))?;
    Ok(out)
}

/// Decodes a WebP to RGBA (`width`, `height`, pixels).
pub fn decode_webp(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>)> {
    let mut decoder = WebPDecoder::new(std::io::Cursor::new(bytes)).map_err(|e| bad(format!("WebP: {e}")))?;
    let (w, h) = decoder.dimensions();
    let mut rgba = vec![0u8; w as usize * h as usize * 4];
    if decoder.has_alpha() {
        decoder.read_image(&mut rgba).map_err(|e| bad(format!("WebP: {e}")))?;
    } else {
        let mut rgb = vec![0u8; w as usize * h as usize * 3];
        decoder.read_image(&mut rgb).map_err(|e| bad(format!("WebP: {e}")))?;
        for (dst, src) in rgba.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
            dst[..3].copy_from_slice(src);
            dst[3] = 255;
        }
    }
    Ok((w as usize, h as usize, rgba))
}

// ---------------------------------------------------------------------------------------------
// Quantization helpers
// ---------------------------------------------------------------------------------------------

struct SplitMix(u64);
impl SplitMix {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

const KMEANS_SEED: u64 = 0x50_47_53_4F_47_32; // "SOG2"
const KMEANS_SAMPLE: usize = 1 << 20;

/// Deterministic seeded 1D k-means with 256 entries: returns the codebook (ascending)
/// and the nearest-entry label of every value.
pub fn kmeans_256(values: &[f32]) -> (Vec<f32>, Vec<u8>) {
    match kmeans_256_cancellable(values, &CancelToken::new()) {
        Ok(result) => result,
        Err(_) => unreachable!("a fresh token is never cancelled"),
    }
}

/// [`kmeans_256`] observing `cancel` once per iteration.
pub fn kmeans_256_cancellable(values: &[f32], cancel: &CancelToken) -> Result<(Vec<f32>, Vec<u8>)> {
    const K: usize = 256;
    let mut sample: Vec<f32> = if values.len() > KMEANS_SAMPLE {
        let mut rng = SplitMix(KMEANS_SEED);
        (0..KMEANS_SAMPLE).map(|_| values[(rng.next() % values.len() as u64) as usize]).collect()
    } else {
        values.to_vec()
    };
    sample.sort_by(f32::total_cmp);
    let n = sample.len().max(1);
    let mut centroids: Vec<f64> =
        (0..K).map(|j| sample.get(((j as f64 + 0.5) / K as f64 * n as f64) as usize).copied().unwrap_or(0.0) as f64).collect();
    for _ in 0..24 {
        cancel.check()?;
        let bounds: Vec<f64> = centroids.windows(2).map(|w| (w[0] + w[1]) / 2.0).collect();
        let mut sums = [0f64; K];
        let mut counts = [0usize; K];
        let mut cluster = 0;
        for &v in &sample {
            while cluster < K - 1 && v as f64 > bounds[cluster] {
                cluster += 1;
            }
            sums[cluster] += v as f64;
            counts[cluster] += 1;
        }
        let mut moved = false;
        for j in 0..K {
            if counts[j] > 0 {
                let mean = sums[j] / counts[j] as f64;
                moved |= mean != centroids[j];
                centroids[j] = mean;
            }
        }
        centroids.sort_by(f64::total_cmp);
        if !moved {
            break;
        }
    }
    let codebook: Vec<f32> = centroids.iter().map(|&c| c as f32).collect();
    cancel.check()?;
    #[cfg(not(target_os = "wasi"))]
    let labels = values.par_iter().map(|&v| nearest(&codebook, v)).collect();
    #[cfg(target_os = "wasi")]
    let labels = values.iter().map(|&v| nearest(&codebook, v)).collect();
    Ok((codebook, labels))
}

fn nearest(codebook: &[f32], v: f32) -> u8 {
    let i = codebook.partition_point(|&c| c < v);
    if i == 0 {
        return 0;
    }
    if i >= codebook.len() {
        return (codebook.len() - 1) as u8;
    }
    if (v - codebook[i - 1]).abs() <= (codebook[i] - v).abs() { (i - 1) as u8 } else { i as u8 }
}

/// Deterministic median-cut palette for SH vectors: returns `(centroids, labels)`.
fn sh_palette(vectors: &[f32], dims: usize, max_palette: usize, cancel: &CancelToken) -> Result<(Vec<f32>, Vec<u16>)> {
    cancel.check()?;
    let n = vectors.len() / dims;
    let k = n.min(max_palette).max(1);
    if n <= k {
        return Ok((vectors.to_vec(), (0..n as u16).collect()));
    }
    let mut order: Vec<u32> = (0..n as u32).collect();
    // Leaves are ranges of `order`; split the one with the largest squared error.
    let stats = |range: &[u32]| -> (f64, usize) {
        let mut best = (0.0, 0);
        for d in 0..dims {
            let (mut s, mut s2) = (0f64, 0f64);
            for &i in range {
                let v = vectors[i as usize * dims + d] as f64;
                s += v;
                s2 += v * v;
            }
            let sse = s2 - s * s / range.len() as f64;
            if sse > best.0 {
                best = (sse, d);
            }
        }
        best
    };
    /// Max-heap key: largest squared error first, lowest leaf index on ties.
    struct Candidate(f64, usize);
    impl PartialEq for Candidate {
        fn eq(&self, other: &Self) -> bool {
            self.cmp(other) == std::cmp::Ordering::Equal
        }
    }
    impl Eq for Candidate {}
    impl PartialOrd for Candidate {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }
    impl Ord for Candidate {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            self.0.total_cmp(&other.0).then(other.1.cmp(&self.1))
        }
    }
    let mut leaves: Vec<(usize, usize, f64, usize)> = Vec::new(); // start, end, sse, dim
    let mut heap = std::collections::BinaryHeap::new();
    let push = |leaves: &mut Vec<(usize, usize, f64, usize)>,
                heap: &mut std::collections::BinaryHeap<Candidate>,
                slot: Option<usize>,
                leaf: (usize, usize, f64, usize)| {
        let id = match slot {
            Some(id) => {
                leaves[id] = leaf;
                id
            }
            None => {
                leaves.push(leaf);
                leaves.len() - 1
            }
        };
        if leaf.1 - leaf.0 > 1 && leaf.2 > 0.0 {
            heap.push(Candidate(leaf.2, id));
        }
    };
    let (sse, dim) = stats(&order);
    push(&mut leaves, &mut heap, None, (0, n, sse, dim));
    while leaves.len() < k {
        if leaves.len().is_multiple_of(1024) {
            cancel.check()?;
        }
        let Some(Candidate(_, pick)) = heap.pop() else { break };
        let (start, end, _, dim) = leaves[pick];
        let mid = (start + end) / 2;
        order[start..end].select_nth_unstable_by(mid - start, |&a, &b| {
            vectors[a as usize * dims + dim].total_cmp(&vectors[b as usize * dims + dim]).then(a.cmp(&b))
        });
        let (sse_a, dim_a) = stats(&order[start..mid]);
        let (sse_b, dim_b) = stats(&order[mid..end]);
        push(&mut leaves, &mut heap, Some(pick), (start, mid, sse_a, dim_a));
        push(&mut leaves, &mut heap, None, (mid, end, sse_b, dim_b));
    }
    leaves.sort_by_key(|leaf| leaf.0);
    let mut centroids = vec![0f32; leaves.len() * dims];
    let mut labels = vec![0u16; n];
    for (label, &(start, end, _, _)) in leaves.iter().enumerate() {
        let mut sum = vec![0f64; dims];
        for &i in &order[start..end] {
            labels[i as usize] = label as u16;
            for d in 0..dims {
                sum[d] += vectors[i as usize * dims + d] as f64;
            }
        }
        for d in 0..dims {
            centroids[label * dims + d] = (sum[d] / (end - start) as f64) as f32;
        }
    }
    Ok((centroids, labels))
}

fn sigmoid(x: f32) -> f64 {
    1.0 / (1.0 + (-(x as f64)).exp())
}

/// Texture dimensions shared by every plane: `W = ceil(sqrt(n))`, `H = ceil(n / W)`.
pub fn texture_size(n: usize) -> Result<(usize, usize)> {
    let width = ((n as f64).sqrt().ceil() as usize).clamp(1, MAX_TEXTURE);
    let height = n.div_ceil(width).max(1);
    if height > MAX_TEXTURE {
        return Err(OptimizerError::TooLarge(format!("{n} splats exceed a {MAX_TEXTURE}x{MAX_TEXTURE} texture")));
    }
    Ok((width, height))
}

/// One encoded SOG (unbundled file set).
pub struct SogFiles {
    pub meta: Value,
    /// `meta.json` first, then the WebP planes.
    pub files: Vec<(String, Vec<u8>)>,
}

fn signed_log(v: f64) -> f64 {
    v.signum() * v.abs().ln_1p()
}

/// Encodes splats as SOG v2, observing `cancel` per k-means iteration and per output file.
pub fn encode_sog(splats: &Splats, max_palette: usize, cancel: &CancelToken) -> Result<SogFiles> {
    cancel.check()?;
    let n = splats.len();
    if n == 0 {
        return Err(bad("cannot encode an empty SOG"));
    }
    let (w, h) = texture_size(n)?;
    let plane = |fill: [u8; 4]| -> Vec<u8> { fill.iter().copied().cycle().take(w * h * 4).collect() };

    // means: n = sign(v) * ln(1 + |v|), 16-bit per axis split in low/high planes.
    let log = |v: f32| signed_log(f64::from(v));
    let mut mins = [f64::INFINITY; 3];
    let mut maxs = [f64::NEG_INFINITY; 3];
    for p in &splats.position {
        for c in 0..3 {
            let v = log(p[c]);
            mins[c] = mins[c].min(v);
            maxs[c] = maxs[c].max(v);
        }
    }
    let (mut means_l, mut means_u) = (plane([0, 0, 0, 255]), plane([0, 0, 0, 255]));
    for (i, p) in splats.position.iter().enumerate() {
        for c in 0..3 {
            let q = if maxs[c] == mins[c] {
                0
            } else {
                (((log(p[c]) - mins[c]) / (maxs[c] - mins[c])).clamp(0.0, 1.0) * 65535.0).round() as u16
            };
            means_l[i * 4 + c] = (q & 0xFF) as u8;
            means_u[i * 4 + c] = (q >> 8) as u8;
        }
    }

    // scales: log domain codebook shared by the three axes.
    let scale_values: Vec<f32> = splats.scale.iter().flatten().copied().collect();
    let (scale_codebook, scale_labels) = kmeans_256_cancellable(&scale_values, cancel)?;
    let mut scales = plane([0, 0, 0, 255]);
    for i in 0..n {
        scales[i * 4..i * 4 + 3].copy_from_slice(&scale_labels[i * 3..i * 3 + 3]);
    }

    // quats: smallest three, A = 252 + index of the largest |component| (wxyz).
    let mut quats = plane([128, 128, 128, 252]);
    for (i, r) in splats.rotation.iter().enumerate() {
        let length = r.iter().map(|&c| (c as f64) * (c as f64)).sum::<f64>().sqrt();
        let mut q: [f64; 4] =
            if length > 0.0 && length.is_finite() { std::array::from_fn(|k| r[k] as f64 / length) } else { [1.0, 0.0, 0.0, 0.0] };
        let mut largest = 0;
        for k in 1..4 {
            if q[k].abs() > q[largest].abs() {
                largest = k;
            }
        }
        if q[largest] < 0.0 {
            q.iter_mut().for_each(|c| *c = -*c);
        }
        let mut slot = 0;
        for (k, &c) in q.iter().enumerate() {
            if k != largest {
                quats[i * 4 + slot] = ((c / std::f64::consts::SQRT_2 + 0.5) * 255.0).round().clamp(0.0, 255.0) as u8;
                slot += 1;
            }
        }
        quats[i * 4 + 3] = 252 + largest as u8;
    }

    // sh0: raw f_dc codebook, A = sigmoid(opacity).
    let dc_values: Vec<f32> = splats.dc.iter().flatten().copied().collect();
    let (dc_codebook, dc_labels) = kmeans_256_cancellable(&dc_values, cancel)?;
    let mut sh0 = plane([0, 0, 0, 0]);
    for i in 0..n {
        sh0[i * 4..i * 4 + 3].copy_from_slice(&dc_labels[i * 3..i * 3 + 3]);
        sh0[i * 4 + 3] = (sigmoid(splats.opacity[i]) * 255.0).round().clamp(0.0, 255.0) as u8;
    }

    let codebook = |values: &[f32]| -> Vec<f64> { values.iter().map(|&v| v as f64).collect() };
    let mut meta = json!({
        "version": 2,
        "count": n,
        "means": { "mins": mins, "maxs": maxs, "files": ["means_l.webp", "means_u.webp"] },
        "scales": { "codebook": codebook(&scale_codebook), "files": ["scales.webp"] },
        "quats": { "files": ["quats.webp"] },
        "sh0": { "codebook": codebook(&dc_codebook), "files": ["sh0.webp"] },
    });
    let mut planes: Vec<(String, Vec<u8>, usize, usize)> = vec![
        ("means_l.webp".into(), means_l, w, h),
        ("means_u.webp".into(), means_u, w, h),
        ("scales.webp".into(), scales, w, h),
        ("quats.webp".into(), quats, w, h),
        ("sh0.webp".into(), sh0, w, h),
    ];

    // shN: palette of SH vectors + shared 256-entry codebook + 16-bit labels.
    if splats.coefficients > 0 {
        let coefficients = splats.coefficients;
        let dims = coefficients * 3;
        cancel.check()?;
        let (centroids, labels) = sh_palette(&splats.rest, dims, max_palette.clamp(1, MAX_PALETTE), cancel)?;
        let palette = centroids.len() / dims;
        let (sh_codebook, sh_labels) = kmeans_256_cancellable(&centroids, cancel)?;
        let (pw, ph) = (64 * coefficients, palette.div_ceil(64));
        let mut image = vec![0u8; pw * ph * 4];
        image.chunks_exact_mut(4).for_each(|px| px[3] = 255);
        for label in 0..palette {
            for k in 0..coefficients {
                let pixel = (label * coefficients + k) * 4;
                for c in 0..3 {
                    image[pixel + c] = sh_labels[label * dims + c * coefficients + k];
                }
            }
        }
        let mut label_plane = plane([0, 0, 0, 255]);
        for (i, &label) in labels.iter().enumerate() {
            label_plane[i * 4] = (label & 0xFF) as u8;
            label_plane[i * 4 + 1] = (label >> 8) as u8;
        }
        meta["shN"] = json!({
            "count": palette,
            "bands": splats.bands(),
            "codebook": codebook(&sh_codebook),
            "files": ["shN_centroids.webp", "shN_labels.webp"],
        });
        planes.push(("shN_centroids.webp".into(), image, pw, ph));
        planes.push(("shN_labels.webp".into(), label_plane, w, h));
    }

    #[cfg(not(target_os = "wasi"))]
    let planes = planes.into_par_iter();
    #[cfg(target_os = "wasi")]
    let planes = planes.into_iter();
    let encoded: Vec<Result<(String, Vec<u8>)>> = planes
        .map(|(name, rgba, pw, ph)| {
            cancel.check()?;
            Ok((name, encode_webp(&rgba, pw, ph)?))
        })
        .collect();
    let mut files =
        vec![("meta.json".to_string(), serde_json::to_vec(&meta).map_err(|e| OptimizerError::Encode(e.to_string()))?)];
    for file in encoded {
        files.push(file?);
    }
    Ok(SogFiles { meta, files })
}

// ---------------------------------------------------------------------------------------------
// Streamed SOG
// ---------------------------------------------------------------------------------------------

/// One Streamed SOG node before serialization.
#[derive(Clone, Debug)]
pub struct LodNode {
    pub level: usize,
    pub children: Vec<usize>,
    /// `(source splat, log-scale boost)` of this node's LOD content.
    pub content: Vec<(u32, f32)>,
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub depth: usize,
}

fn split_indices(splats: &Splats, mut points: Vec<u32>) -> Vec<Vec<u32>> {
    let bounds = merge::position_bounds(splats, &points);
    let mid = spill::midpoint(bounds);
    let mut counts = [0usize; 8];
    for &i in &points {
        counts[spill::octant(splats.position[i as usize], mid)] += 1;
    }
    if counts.iter().any(|&n| n > points.len() / 2) {
        let axis = merge::longest_axis(bounds);
        let middle = points.len() / 2;
        points.select_nth_unstable_by(middle, |&a, &b| merge::rank_cmp(splats, axis, a, b));
        let (left, right) = points.split_at(middle);
        vec![left.to_vec(), right.to_vec()]
    } else {
        let mut octants = counts.map(Vec::with_capacity);
        for i in points {
            octants[spill::octant(splats.position[i as usize], mid)].push(i);
        }
        octants.into_iter().filter(|g| !g.is_empty()).collect()
    }
}

fn importance(scale: [f32; 3], opacity: f32) -> f64 {
    sigmoid(opacity) * (f64::from(scale[0] + scale[1] + scale[2])).exp()
}

struct LodBuilder<'a> {
    splats: &'a Splats,
    leaf_capacity: usize,
    max_coarse_splats: usize,
    node_count: &'a mut usize,
    nodes: Vec<LodNode>,
    ctx: &'a OptimizeContext,
}

impl LodBuilder<'_> {
    /// Partitions `points` into a spatial tree; returns the node index.
    fn split(&mut self, points: Vec<u32>, depth: usize) -> Result<usize> {
        self.ctx.cancel.check()?;
        if *self.node_count >= MAX_LOD_NODES {
            return Err(too_many_nodes());
        }
        *self.node_count += 1;
        let id = self.nodes.len();
        self.nodes.push(LodNode { level: 0, children: Vec::new(), content: Vec::new(), min: [0.0; 3], max: [0.0; 3], depth });
        if points.len() <= self.leaf_capacity {
            self.nodes[id].content = points.iter().map(|&i| (i, 0.0)).collect();
            return Ok(id);
        }
        if depth + 1 >= MAX_LOD_DEPTH {
            return Err(OptimizerError::TooLarge("Streamed SOG leaf exceeds its capacity at the depth limit".into()));
        }
        let groups = split_indices(self.splats, points);
        let mut children = Vec::with_capacity(groups.len());
        for group in groups {
            children.push(self.split(group, depth + 1)?);
        }
        self.nodes[id].children = children;
        Ok(id)
    }

    /// Bottom-up coarse LODs and padded bounds; returns the subtree leaf splats.
    fn coarsen(&mut self, id: usize) -> Result<Vec<u32>> {
        self.ctx.cancel.check()?;
        let children = self.nodes[id].children.clone();
        if children.is_empty() {
            let leaf: Vec<u32> = self.nodes[id].content.iter().map(|&(i, _)| i).collect();
            self.set_bounds(id, &[]);
            return Ok(leaf);
        }
        let mut leaves = Vec::new();
        for &child in &children {
            leaves.extend(self.coarsen(child)?);
        }
        let child_total: usize = children.iter().map(|&c| self.nodes[c].content.len()).sum();
        let target = (child_total / 4).clamp(1, self.max_coarse_splats);
        debug_assert!(target < child_total);
        // Each selected splat stands in for `leaves / target` original splats of the subtree, so
        // its volume grows by that factor (radius by the cube root). Using the children's LOD
        // counts instead would under-size every level >= 2 and leave coarse roots sparse.
        let boost = scale_boost(leaves.len(), target);
        let selected = select(self.splats, &leaves, target);
        self.nodes[id].content = selected.into_iter().map(|i| (i, boost)).collect();
        self.nodes[id].level = 1 + children.iter().map(|&c| self.nodes[c].level).max().unwrap_or(0);
        self.set_bounds(id, &children);
        Ok(leaves)
    }

    fn set_bounds(&mut self, id: usize, children: &[usize]) {
        let mut bounds = EMPTY_BOUNDS;
        for &(i, boost) in &self.nodes[id].content {
            extend_bounds(&mut bounds, merge::splat_bounds(self.splats, i as usize, boost));
        }
        for &child in children {
            extend_bounds(&mut bounds, (self.nodes[child].min, self.nodes[child].max));
        }
        (self.nodes[id].min, self.nodes[id].max) = bounds;
    }
}

fn subsample_grid(target: usize) -> usize {
    (target as f64).cbrt().ceil().max(1.0) as usize
}

fn subsample_cell((lo, hi): merge::Bounds, grid: usize, p: [f32; 3]) -> usize {
    let mut id = 0;
    for c in (0..3).rev() {
        let extent = hi[c] - lo[c];
        let k = if extent > 0.0 { (((f64::from(p[c]) - lo[c]) / extent) * grid as f64) as usize } else { 0 };
        id = id * grid + k.min(grid - 1);
    }
    id
}

/// Importance-ranked, voxel-stratified selection of `target` splats.
fn select(splats: &Splats, candidates: &[u32], target: usize) -> Vec<u32> {
    let bounds = merge::position_bounds(splats, candidates);
    let grid = subsample_grid(target);
    let mut ranked: Vec<(usize, f64, u32)> = candidates
        .iter()
        .map(|&i| {
            let at = i as usize;
            (subsample_cell(bounds, grid, splats.position[at]), importance(splats.scale[at], splats.opacity[at]), i)
        })
        .collect();
    // Order inside each voxel by importance, then interleave voxels by rank.
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
    let mut previous = None;
    let mut rank = 0;
    for (cell, _, _) in &mut ranked {
        rank = if previous == Some(*cell) { rank + 1 } else { 0 };
        previous = Some(*cell);
        *cell = rank;
    }
    ranked.select_nth_unstable_by(target - 1, |a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
    ranked.truncate(target);
    let mut chosen: Vec<u32> = ranked.into_iter().map(|e| e.2).collect();
    chosen.sort_unstable();
    chosen
}

fn too_many_nodes() -> OptimizerError {
    OptimizerError::TooLarge(format!(
        "the Streamed SOG tree exceeds {MAX_LOD_NODES} nodes; raise --min-node-splats within the runtime chunk limit"
    ))
}

/// Log-scale boost of a coarse LOD splat standing in for `subtree_leaves / target` leaf splats.
pub fn scale_boost(subtree_leaves: usize, target: usize) -> f32 {
    ((subtree_leaves as f64 / target.max(1) as f64).cbrt()).ln() as f32
}

/// Builds the legacy indexed Subsample tree (node 0 is the root).
/// Use [`encode_streamed`] for the configured coarsening mode.
pub fn build_lod_tree(splats: &Splats, leaf_capacity: usize, ctx: &OptimizeContext) -> Result<Vec<LodNode>> {
    let mut node_count = 0;
    build_legacy_tree(splats, leaf_capacity, usize::MAX, 0, &mut node_count, ctx)
}

fn build_legacy_tree(
    splats: &Splats,
    leaf_capacity: usize,
    max_coarse_splats: usize,
    depth: usize,
    node_count: &mut usize,
    ctx: &OptimizeContext,
) -> Result<Vec<LodNode>> {
    if splats.is_empty() {
        return Err(bad("cannot build an empty SOG tree"));
    }
    if depth >= MAX_LOD_DEPTH || splats.len() as u64 > u32::MAX.into() {
        return Err(OptimizerError::TooLarge("subtree exceeds the indexed Streamed SOG limits".into()));
    }
    let mut builder =
        LodBuilder { splats, leaf_capacity: leaf_capacity.max(1), max_coarse_splats, node_count, nodes: Vec::new(), ctx };
    builder.split((0..splats.len() as u32).collect(), depth)?;
    builder.coarsen(0)?;
    Ok(builder.nodes)
}

// ---------------------------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------------------------

/// Output layout.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SogMode {
    /// A single `.sog` Store ZIP.
    Bundle,
    /// A directory with `lod-meta.json` and unbundled SOG chunks.
    Streamed,
}

/// Coarsening strategy for a Streamed SOG tree.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SogCoarsenMode {
    /// Match child Gaussian moments and carry additive optical mass.
    #[default]
    Merge,
    /// Pick representative splats and boost their scales.
    Subsample,
}

/// Default memory budget shared by the CLI and desktop runtime.
pub const DEFAULT_MEMORY_BUDGET_MB: u64 = 2048;
/// Lowest supported budget for SH0 through SH2 (SH3 requires 1024 MiB).
pub const MIN_MEMORY_BUDGET_MB: u64 = 768;

/// Tunables for the SOG pipeline.
#[derive(Clone, Debug)]
pub struct SogOptions {
    pub mode: SogMode,
    pub coarsen: SogCoarsenMode,
    /// Leaves hold up to `4 * min_node_splats`, capped by the chunk size.
    pub min_node_splats: usize,
    /// Maximum splats per streamed SOG chunk file.
    pub max_file_splats: usize,
    /// Maximum shN palette entries.
    pub sh_palette: usize,
    pub memory_budget_bytes: u64,
    pub temp_dir: Option<PathBuf>,
    /// Use disk buckets even when the input fits in memory.
    pub force_out_of_core: bool,
    /// Limit the record count in a resident bucket below the planned cap.
    pub bucket_cap_override: Option<u64>,
    pub no_atomic_publish: bool,
    pub browser_budget: bool,
    /// Number of external encoder slots. Enabled with the browser control path.
    pub external_encoders: usize,
}

impl Default for SogOptions {
    fn default() -> Self {
        Self {
            mode: SogMode::Bundle,
            coarsen: SogCoarsenMode::Merge,
            min_node_splats: 16_384,
            max_file_splats: DEFAULT_MAX_FILE_SPLATS,
            sh_palette: MAX_PALETTE,
            memory_budget_bytes: DEFAULT_MEMORY_BUDGET_MB * MIB,
            temp_dir: None,
            force_out_of_core: false,
            bucket_cap_override: None,
            no_atomic_publish: false,
            browser_budget: false,
            external_encoders: 0,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SogDetails {
    mode: SogMode,
    execution: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    coarsen: Option<SogCoarsenMode>,
    splats: u64,
    dropped_non_finite: u64,
    sh_bands: usize,
    lod_levels: usize,
    files: usize,
    lod_splats: u64,
}

/// Streamed output: `(relative path, bytes)` files plus statistics.
pub struct StreamedOutput {
    pub files: Vec<(String, Vec<u8>)>,
    pub lod_meta: Value,
    pub nodes: usize,
    pub lod_levels: usize,
    pub max_depth: usize,
    pub chunk_files: usize,
    pub lod_splats: usize,
}

fn encode_error(e: serde_json::Error) -> OptimizerError {
    OptimizerError::Encode(e.to_string())
}

fn encode_threads() -> usize {
    #[cfg(not(target_os = "wasi"))]
    return rayon::current_num_threads();
    #[cfg(target_os = "wasi")]
    1
}

/// Encodes the Streamed SOG layout and collects its bytes for in-memory callers.
pub fn encode_streamed(splats: &Splats, options: &SogOptions, ctx: &OptimizeContext) -> Result<StreamedOutput> {
    if splats.is_empty() {
        return Err(bad("cannot encode an empty SOG"));
    }
    let plan = SogMemoryPlan::new(options, splats.coefficients, encode_threads())?;
    spill::preflight(splats.len() as u64, plan.leaf_capacity)?;
    if splats.len() as u64 > u32::MAX.into() {
        return Err(OptimizerError::TooLarge("use file-backed conversion for large Streamed SOGs".into()));
    }
    let temp_dir = std::env::temp_dir();
    let scratch = ScratchDir::new(Path::new("webviewer-opt"), Some(options.temp_dir.as_deref().unwrap_or(&temp_dir)))?;
    let files = Mutex::new(Vec::new());
    let output = stream::encode(stream::Source::Resident(splats), options, &plan, &scratch, ctx, |name, bytes| {
        files.lock().unwrap().push((name, bytes));
        Ok(())
    })?;
    let mut files = files.into_inner().unwrap();
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let lod_meta = serde_json::to_value(&output.manifest).map_err(encode_error)?;
    files.insert(0, ("lod-meta.json".into(), serde_json::to_vec(&output.manifest).map_err(encode_error)?));
    Ok(StreamedOutput {
        files,
        lod_meta,
        nodes: output.nodes,
        lod_levels: output.manifest.lod_levels,
        max_depth: output.max_depth,
        chunk_files: output.manifest.filenames.len(),
        lod_splats: output.lod_splats as usize,
    })
}

/// Encodes a `.sog` Store ZIP in memory.
pub fn encode_bundle(splats: &Splats, options: &SogOptions) -> Result<Vec<u8>> {
    encode_bundle_cancellable(splats, options, &CancelToken::new())
}

/// [`encode_bundle`] observing `cancel`.
pub fn encode_bundle_cancellable(splats: &Splats, options: &SogOptions, cancel: &CancelToken) -> Result<Vec<u8>> {
    if splats.len() > MAX_BUNDLE_SPLATS {
        return Err(OptimizerError::TooLarge(format!(
            "{} splats exceed the {MAX_BUNDLE_SPLATS} limit of a single SOG; use --mode streamed",
            splats.len()
        )));
    }
    let sog = encode_sog(splats, options.sh_palette, cancel)?;
    let mut zip = StoreZipWriter::new();
    for (name, bytes) in &sog.files {
        zip.add(name, bytes)?;
    }
    zip.finish()
}

/// Converts a 3DGS `.ply` into a `.sog` bundle or a Streamed SOG directory.
pub fn convert(input: &Path, output: &Path, options: &SogOptions, ctx: &OptimizeContext) -> Result<OptimizeReport> {
    let started = Instant::now();
    if options.no_atomic_publish && (options.mode != SogMode::Streamed || ctx.force) {
        return Err(bad("--no-atomic-publish requires streamed mode and a fresh output directory"));
    }
    if cfg!(target_os = "wasi") && !options.no_atomic_publish {
        return Err(bad("WASI requires --no-atomic-publish"));
    }
    if options.external_encoders != 0
        && (!cfg!(target_os = "wasi") || !options.no_atomic_publish || options.external_encoders > 4)
    {
        return Err(bad("--external-encoders requires a WASI streamed output and at most four slots"));
    }
    crate::atomic::check_overlap(input, output, options.temp_dir.as_deref())?;
    crate::atomic::check_output(output, ctx.force)?;
    ctx.cancel.check()?;
    let mut ply = PlyFile::open(input)?;
    let coefficients = ply.layout.coefficients;
    let mut report = OptimizeReport::new(Pipeline::Sog, input, output);
    let mut details = SogDetails {
        mode: options.mode,
        execution: "in-memory",
        coarsen: (options.mode == SogMode::Streamed).then_some(options.coarsen),
        splats: 0,
        dropped_non_finite: 0,
        sh_bands: usize::from(sh_bands(coefficients)),
        lod_levels: 1,
        files: 1,
        lod_splats: 0,
    };
    match options.mode {
        SogMode::Bundle => {
            SogMemoryPlan::validate_bundle(ply.layout.count, coefficients, options)?;
            ctx.progress.report(Stage::Read, 0, ply.layout.count);
            let partial = PartialFile::new(output, ctx.force)?;
            let (splats, dropped) = ply.collect(&ctx.cancel)?;
            ctx.progress.report(Stage::Read, ply.layout.count, ply.layout.count);
            let bytes = encode_bundle_cancellable(&splats, options, &ctx.cancel)?;
            ctx.progress.report(Stage::Write, 0, 1);
            ctx.cancel.check()?;
            partial.write_all(&bytes)?;
            ctx.cancel.check()?;
            partial.commit()?;
            details.splats = splats.len() as u64;
            details.dropped_non_finite = dropped;
            details.lod_splats = details.splats;
            report.nodes = 1;
        }
        SogMode::Streamed => {
            let plan = SogMemoryPlan::new(options, coefficients, encode_threads())?;
            spill::preflight(ply.layout.count, plan.leaf_capacity)?;
            let sibling_subpages = 8 * plan.leaf_capacity.div_ceil(4096);
            if sibling_subpages > 128 {
                report.warnings.push(format!(
                    "eight maximum-size LOD leaves need {sibling_subpages} subpages and may exceed staging capacity at the default 512 MiB viewer budget"
                ));
            }
            ctx.progress.report(Stage::Read, 0, ply.layout.count);
            if options.max_file_splats > plan.max_file_splats {
                report
                    .warnings
                    .push(format!("reduced --max-file-splats to {} for the cache and memory budget", plan.max_file_splats));
            }
            let resident;
            let source = if plan.in_memory(ply.layout.count, options) {
                let (splats, dropped) = ply.collect(&ctx.cancel)?;
                details.splats = splats.len() as u64;
                details.dropped_non_finite = dropped;
                resident = splats;
                ctx.progress.report(Stage::Read, ply.layout.count, ply.layout.count);
                stream::Source::Resident(&resident)
            } else {
                details.execution = "out-of-core";
                let mut survey = spill::Survey::new();
                let total = ply.layout.count;
                details.dropped_non_finite = ply.scan(&ctx.cancel, |record| {
                    survey.visit(record);
                    if survey.count().is_multiple_of(CANCEL_STRIDE as u64) {
                        ctx.progress.report(Stage::Read, survey.count(), total);
                    }
                    Ok(())
                })?;
                details.splats = survey.count();
                ctx.progress.report(Stage::Read, total, total);
                stream::Source::File(&mut ply, survey)
            };
            spill::preflight(details.splats, plan.leaf_capacity)?;
            let partial =
                if options.no_atomic_publish { PartialDir::direct(output)? } else { PartialDir::new(output, ctx.force)? };
            let scratch = ScratchDir::new(output, options.temp_dir.as_deref())?;
            let streamed = stream::encode(source, options, &plan, &scratch, ctx, |name, bytes| {
                partial.write_cancellable(&name, &bytes, &ctx.cancel)
            })?;
            drop(scratch);
            ctx.progress.report(Stage::Write, 0, 1);
            let bytes = serde_json::to_vec(&streamed.manifest).map_err(encode_error)?;
            partial.write_cancellable("lod-meta.json", &bytes, &ctx.cancel)?;
            ctx.progress.report(Stage::Write, 1, 1);
            ctx.progress.report(Stage::Finalize, 0, 1);
            ctx.cancel.check()?;
            partial.commit()?;
            report.nodes = streamed.nodes as u64;
            report.max_depth = streamed.max_depth as u32;
            details.lod_levels = streamed.manifest.lod_levels;
            details.files = streamed.manifest.filenames.len();
            details.lod_splats = streamed.lod_splats;
        }
    }
    if details.dropped_non_finite > 0 {
        report.warnings.push(format!("dropped {} splats with non-finite values", details.dropped_non_finite));
    }
    ctx.progress.report(Stage::Done, 1, 1);
    report.items = details.splats;
    report.output_bytes = crate::output_size(output);
    report.details = serde_json::to_value(details).map_err(encode_error)?;
    report.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn webp_lossless_round_trip_preserves_rgb_under_zero_alpha_and_quaternion_modes() {
        let (w, h) = (37usize, 19usize);
        let mut rgba = vec![0u8; w * h * 4];
        for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
            px[0] = (i * 7 % 256) as u8;
            px[1] = (i * 13 % 256) as u8 | 1;
            px[2] = (255 - i % 256) as u8;
            px[3] = match i % 6 {
                0 | 1 => 0,         // A = 0 with nonzero RGB must survive
                k => 250 + k as u8, // 252..255
            };
        }
        let bytes = encode_webp(&rgba, w, h).unwrap();
        assert_eq!(&bytes[12..16], b"VP8L", "lossless VP8L bitstream");
        let (dw, dh, decoded) = decode_webp(&bytes).unwrap();
        assert_eq!((dw, dh), (w, h));
        assert_eq!(decoded, rgba, "bit-exact round trip");
        assert!(decoded.chunks_exact(4).any(|px| px[3] == 0 && px[0] | px[1] | px[2] != 0));
        for a in 252..=255u8 {
            assert!(decoded.chunks_exact(4).any(|px| px[3] == a));
        }
    }

    #[test]
    fn kmeans_is_deterministic_sorted_and_exact_for_few_values() {
        let values: Vec<f32> = (0..5000).map(|i| ((i * 37 % 101) as f32 - 50.0) * 0.25).collect();
        let (codebook, labels) = kmeans_256(&values);
        assert_eq!(codebook.len(), 256);
        assert!(codebook.windows(2).all(|w| w[0] <= w[1]));
        for (v, &l) in values.iter().zip(&labels) {
            assert_eq!(codebook[l as usize], *v, "101 distinct values are represented exactly");
        }
        assert_eq!(kmeans_256(&values), (codebook, labels));
        let (constant, _) = kmeans_256(&[1.5; 10]);
        assert!(constant.iter().all(|&c| c == 1.5));
    }

    #[test]
    fn palette_is_identity_when_small_and_bounded_when_large() {
        let vectors: Vec<f32> = (0..9 * 10).map(|i| i as f32).collect();
        let (centroids, labels) = sh_palette(&vectors, 9, 100, &CancelToken::new()).unwrap();
        assert_eq!(centroids, vectors);
        assert_eq!(labels, (0..10).collect::<Vec<u16>>());
        let vectors: Vec<f32> = (0..9 * 1000).map(|i| ((i * 7919) % 1013) as f32).collect();
        let (centroids, labels) = sh_palette(&vectors, 9, 64, &CancelToken::new()).unwrap();
        assert_eq!(centroids.len(), 64 * 9);
        assert!(labels.iter().all(|&l| l < 64));
        assert_eq!(sh_palette(&vectors, 9, 64, &CancelToken::new()).unwrap(), (centroids, labels));
    }

    #[test]
    fn cancellation_stops_kmeans_ply_parsing_and_sog_encoding() {
        let token = CancelToken::new();
        token.cancel();
        let values: Vec<f32> = (0..1000).map(|i| i as f32).collect();
        assert!(matches!(kmeans_256_cancellable(&values, &token), Err(OptimizerError::Cancelled)));
        let splats = test_splats(64);
        assert!(matches!(read_ply_cancellable(&write_ply(&splats), &token), Err(OptimizerError::Cancelled)));
        assert!(matches!(encode_sog(&splats, 16, &token), Err(OptimizerError::Cancelled)));
        assert!(encode_sog(&splats, 16, &CancelToken::new()).is_ok());
    }

    /// Deterministic splats on a 3D lattice (SH degree 1).
    fn test_splats(n: usize) -> Splats {
        let mut splats = Splats::with_capacity(3, n);
        for i in 0..n {
            let f = i as f32;
            splats.position.push([(i % 17) as f32 * 0.5, (i / 17 % 13) as f32 * 0.5, (i / 221) as f32 * 0.5]);
            splats.scale.push([-3.0 + (f * 0.37).sin() * 0.2, -3.1, -2.9]);
            splats.rotation.push([1.0, 0.0, 0.0, 0.0]);
            splats.dc.push([(f * 0.1).sin(), 0.2, -0.3]);
            splats.opacity.push((f * 0.07).cos() * 3.0);
            splats.rest.extend((0..9).map(|k| ((i * 9 + k) % 23) as f32 * 0.01));
        }
        splats
    }

    #[test]
    fn coarse_boost_uses_the_subtree_leaf_count_at_every_level() {
        let splats = test_splats(4000);
        let ctx = OptimizeContext::new(Pipeline::Sog);
        let options = SogOptions { coarsen: SogCoarsenMode::Subsample, min_node_splats: 10, ..SogOptions::default() };
        let nodes = build_lod_tree(&splats, 4 * options.min_node_splats, &ctx).unwrap();
        let streamed = encode_streamed(&splats, &options, &ctx).unwrap();
        assert_eq!(streamed.lod_splats, nodes.iter().map(|node| node.content.len()).sum::<usize>());
        assert!(nodes[0].level >= 3, "the test needs a deep tree, got level {}", nodes[0].level);
        fn leaves(nodes: &[LodNode], id: usize) -> usize {
            if nodes[id].children.is_empty() {
                nodes[id].content.len()
            } else {
                nodes[id].children.iter().map(|&c| leaves(nodes, c)).sum()
            }
        }
        let mut checked = BTreeMap::<usize, usize>::new();
        for (id, node) in nodes.iter().enumerate() {
            if node.children.is_empty() {
                assert!(node.content.iter().all(|&(_, boost)| boost == 0.0));
                continue;
            }
            let subtree = leaves(&nodes, id);
            let target = node.content.len();
            let expected = (subtree as f64 / target as f64).cbrt().ln() as f32;
            assert_eq!(scale_boost(subtree, target), expected);
            assert!(node.content.iter().all(|&(_, boost)| boost == expected), "node {id} level {}", node.level);
            // A level-L splat stands in for about 4^L leaf splats.
            let ideal = 4f64.powi(node.level as i32).cbrt().ln();
            assert!((expected as f64 - ideal).abs() < 0.35, "level {}: {expected} vs {ideal}", node.level);
            *checked.entry(node.level).or_default() += 1;
        }
        assert!(checked.contains_key(&2) && checked.contains_key(&3), "{checked:?}");
        assert!(nodes.iter().all(|n| n.min.iter().chain(&n.max).all(|v| v.is_finite())));
    }

    #[test]
    fn huge_log_scales_keep_bounds_finite() {
        let mut splats = test_splats(300);
        splats.scale[0] = [1.0e30, 5.0e37, 3.0e38];
        let ctx = OptimizeContext::new(Pipeline::Sog);
        let nodes = build_lod_tree(&splats, 8, &ctx).unwrap();
        for node in &nodes {
            assert!(node.min.iter().chain(&node.max).all(|v| v.is_finite()), "{node:?}");
        }
        let text = serde_json::to_string(&json!({ "min": nodes[0].min, "max": nodes[0].max })).unwrap();
        assert!(!text.contains("null"), "{text}");
        assert!(merge::extent(merge::splat_bounds(&splats, 0, 0.0)) <= 6.0 * (MAX_LOG_SCALE as f64).exp());
    }

    #[test]
    fn default_chunk_files_fit_the_runtime_cache() {
        assert_eq!(SogOptions::default().max_file_splats, 262_144);
        // About 80 decoded bytes per SH3 splat: a default chunk stays well inside the 64 MiB sogFileCache.
        const { assert!(DEFAULT_MAX_FILE_SPLATS * 80 < 64 * 1024 * 1024 / 2) };
    }

    #[test]
    fn texture_sizes_cover_count() {
        for n in [1, 2, 3, 15, 16, 17, 1000, 3_000_000] {
            let (w, h) = texture_size(n).unwrap();
            assert!(w * h >= n && w <= MAX_TEXTURE && h <= MAX_TEXTURE);
        }
    }
}
