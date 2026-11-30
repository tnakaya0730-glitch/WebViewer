//! 3D Gaussian splat PLY to SOG v2 (`.sog` Store ZIP) or Streamed SOG (`lod-meta.json` v1).
//!
//! The encoding mirrors `packages/core/src/splat/sogLoader.ts` exactly. No axis is flipped:
//! the loader applies the same `diag(1, -1, -1)` it uses for PLY input.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use image_webp::{ColorType, WebPDecoder, WebPEncoder};
use rayon::prelude::*;
use serde::Serialize;
use serde_json::{Value, json};

use crate::atomic::{PartialDir, PartialFile};
use crate::zip_store::StoreZipWriter;
use crate::{CancelToken, OptimizeContext, OptimizeReport, OptimizerError, Pipeline, Result, Stage};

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
        SH_COEFFICIENTS.iter().position(|&c| c == self.coefficients).unwrap_or(0)
    }

    fn rest_of(&self, i: usize) -> &[f32] {
        let d = self.coefficients * 3;
        &self.rest[i * d..(i + 1) * d]
    }

    fn push_from(&mut self, src: &Splats, i: usize, boost: f32) {
        self.position.push(src.position[i]);
        let s = src.scale[i];
        self.scale.push([s[0] + boost, s[1] + boost, s[2] + boost]);
        self.rotation.push(src.rotation[i]);
        self.dc.push(src.dc[i]);
        self.opacity.push(src.opacity[i]);
        self.rest.extend_from_slice(src.rest_of(i));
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

#[derive(Clone, Copy)]
enum Scalar {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

impl Scalar {
    fn parse(name: &str) -> Option<Scalar> {
        Some(match name {
            "char" | "int8" => Scalar::I8,
            "uchar" | "uint8" => Scalar::U8,
            "short" | "int16" => Scalar::I16,
            "ushort" | "uint16" => Scalar::U16,
            "int" | "int32" => Scalar::I32,
            "uint" | "uint32" => Scalar::U32,
            "float" | "float32" => Scalar::F32,
            "double" | "float64" => Scalar::F64,
            _ => return None,
        })
    }
    fn size(self) -> usize {
        match self {
            Scalar::I8 | Scalar::U8 => 1,
            Scalar::I16 | Scalar::U16 => 2,
            Scalar::I32 | Scalar::U32 | Scalar::F32 => 4,
            Scalar::F64 => 8,
        }
    }
    fn read(self, b: &[u8]) -> f32 {
        match self {
            Scalar::I8 => b[0] as i8 as f32,
            Scalar::U8 => b[0] as f32,
            Scalar::I16 => i16::from_le_bytes([b[0], b[1]]) as f32,
            Scalar::U16 => u16::from_le_bytes([b[0], b[1]]) as f32,
            Scalar::I32 => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32,
            Scalar::U32 => u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32,
            Scalar::F32 => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            Scalar::F64 => f64::from_le_bytes(b[..8].try_into().unwrap_or_default()) as f32,
        }
    }
}

struct Element {
    name: String,
    count: usize,
    properties: Vec<(String, Scalar)>,
}

/// Parses a binary little-endian 3DGS PLY. Splats with any non-finite value are dropped.
pub fn read_ply(bytes: &[u8]) -> Result<(Splats, usize)> {
    read_ply_cancellable(bytes, &CancelToken::new())
}

/// [`read_ply`] observing `cancel` every 65 536 records.
pub fn read_ply_cancellable(bytes: &[u8], cancel: &CancelToken) -> Result<(Splats, usize)> {
    let end = bytes.windows(11).position(|w| w == b"end_header\n").ok_or_else(|| bad("missing PLY end_header"))?;
    let header = std::str::from_utf8(&bytes[..end]).map_err(|_| bad("PLY header is not UTF-8"))?;
    let mut lines = header.lines().map(str::trim);
    if lines.next() != Some("ply") {
        return Err(bad("not a PLY file"));
    }
    let mut elements: Vec<Element> = Vec::new();
    let mut format_ok = false;
    for line in lines {
        let words: Vec<&str> = line.split_whitespace().collect();
        match words.as_slice() {
            ["format", "binary_little_endian", "1.0"] => format_ok = true,
            ["format", other, ..] => {
                return Err(OptimizerError::UnsupportedInput(format!("PLY format {other} (binary_little_endian required)")));
            }
            ["element", name, count] => elements.push(Element {
                name: name.to_string(),
                count: count.parse().map_err(|_| bad("invalid PLY element count"))?,
                properties: Vec::new(),
            }),
            ["property", "list", ..] => {
                return Err(OptimizerError::UnsupportedInput("PLY list properties".into()));
            }
            ["property", kind, name] => {
                let scalar = Scalar::parse(kind).ok_or_else(|| bad(format!("unknown PLY type {kind}")))?;
                elements
                    .last_mut()
                    .ok_or_else(|| bad("PLY property before element"))?
                    .properties
                    .push((name.to_string(), scalar));
            }
            _ => {}
        }
    }
    if !format_ok {
        return Err(bad("missing PLY format line"));
    }
    let mut at = end + 11;
    let mut vertex = None;
    for element in &elements {
        let stride: usize = element.properties.iter().map(|(_, s)| s.size()).sum();
        let size = stride.checked_mul(element.count).ok_or_else(|| bad("PLY element too large"))?;
        if element.name == "vertex" {
            vertex = Some((element, at, stride));
            break;
        }
        at += size;
    }
    let (element, start, stride) = vertex.ok_or_else(|| bad("PLY has no vertex element"))?;
    if element.properties.iter().any(|(name, _)| name.starts_with("packed_") || name == "min_x") {
        return Err(OptimizerError::UnsupportedInput("compressed PLY splats".into()));
    }
    let data = bytes.get(start..start + stride * element.count).ok_or_else(|| bad("PLY vertex data is truncated"))?;
    let mut offsets: BTreeMap<&str, (usize, Scalar)> = BTreeMap::new();
    let mut offset = 0;
    for (name, scalar) in &element.properties {
        offsets.insert(name.as_str(), (offset, *scalar));
        offset += scalar.size();
    }
    let field = |name: &str| offsets.get(name).copied().ok_or_else(|| bad(format!("PLY is missing property {name}")));
    let required: Vec<(usize, Scalar)> = [
        "x", "y", "z", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3", "f_dc_0", "f_dc_1", "f_dc_2",
        "opacity",
    ]
    .iter()
    .map(|name| field(name))
    .collect::<Result<_>>()?;
    let rest_count = (0..).take_while(|i| offsets.contains_key(format!("f_rest_{i}").as_str())).count();
    let coefficients = match rest_count {
        0 => 0,
        9 => 3,
        24 => 8,
        45 => 15,
        other => return Err(bad(format!("unsupported number of f_rest properties ({other})"))),
    };
    let rest: Vec<(usize, Scalar)> = (0..rest_count).map(|i| field(&format!("f_rest_{i}"))).collect::<Result<_>>()?;
    let mut splats = Splats::with_capacity(coefficients, element.count);
    let mut dropped = 0;
    let mut values = [0f32; 14];
    let mut rest_values = vec![0f32; rest_count];
    for (index, record) in data.chunks_exact(stride).enumerate() {
        if index % CANCEL_STRIDE == 0 {
            cancel.check()?;
        }
        for (value, &(at, scalar)) in values.iter_mut().zip(&required) {
            *value = scalar.read(&record[at..]);
        }
        for (value, &(at, scalar)) in rest_values.iter_mut().zip(&rest) {
            *value = scalar.read(&record[at..]);
        }
        if !values.iter().chain(&rest_values).all(|v| v.is_finite()) {
            dropped += 1;
            continue;
        }
        let v = values;
        splats.position.push([v[0], v[1], v[2]]);
        splats.scale.push([v[3], v[4], v[5]]);
        splats.rotation.push([v[6], v[7], v[8], v[9]]);
        splats.dc.push([v[10], v[11], v[12]]);
        splats.opacity.push(v[13]);
        splats.rest.extend_from_slice(&rest_values);
    }
    if splats.is_empty() {
        return Err(bad("the PLY contains no finite splats"));
    }
    Ok((splats, dropped))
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
    let labels = values.par_iter().map(|&v| nearest(&codebook, v)).collect();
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
fn sh_palette(vectors: &[f32], dims: usize, max_palette: usize) -> (Vec<f32>, Vec<u16>) {
    let n = vectors.len() / dims;
    let k = n.min(max_palette).max(1);
    if n <= k {
        return (vectors.to_vec(), (0..n as u16).collect());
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
    (centroids, labels)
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
    let log = |v: f32| (v as f64).signum() * (v as f64).abs().ln_1p();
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
        let (centroids, labels) = sh_palette(&splats.rest, dims, max_palette.clamp(1, MAX_PALETTE));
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

    let encoded: Vec<Result<(String, Vec<u8>)>> = planes
        .into_par_iter()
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

fn radius(splats: &Splats, i: usize, boost: f32) -> f64 {
    let s = splats.scale[i];
    // Clamped so a huge (but finite) log scale can never make lod-meta bounds `inf`/`null`.
    let log_scale = (s[0].max(s[1]).max(s[2]) + boost).clamp(-MAX_LOG_SCALE, MAX_LOG_SCALE);
    3.0 * (log_scale as f64).exp()
}

fn importance(splats: &Splats, i: usize) -> f64 {
    let s = splats.scale[i];
    sigmoid(splats.opacity[i]) * ((s[0] + s[1] + s[2]) as f64).exp()
}

struct LodBuilder<'a> {
    splats: &'a Splats,
    leaf_capacity: usize,
    nodes: Vec<LodNode>,
    ctx: &'a OptimizeContext,
}

impl LodBuilder<'_> {
    /// Partitions `points` into a spatial tree; returns the node index.
    fn split(&mut self, mut points: Vec<u32>, depth: usize) -> Result<usize> {
        self.ctx.cancel.check()?;
        if self.nodes.len() >= MAX_LOD_NODES {
            return Err(OptimizerError::TooLarge(format!(
                "the Streamed SOG tree exceeds {MAX_LOD_NODES} nodes; raise --min-node-splats"
            )));
        }
        let id = self.nodes.len();
        self.nodes.push(LodNode { level: 0, children: Vec::new(), content: Vec::new(), min: [0.0; 3], max: [0.0; 3], depth });
        if points.len() <= self.leaf_capacity || depth + 1 >= MAX_LOD_DEPTH {
            self.nodes[id].content = points.iter().map(|&i| (i, 0.0)).collect();
            return Ok(id);
        }
        let (lo, hi) = self.position_bounds(&points);
        let mid: [f32; 3] = std::array::from_fn(|c| ((lo[c] as f64 + hi[c] as f64) / 2.0) as f32);
        let mut octants: [Vec<u32>; 8] = Default::default();
        for &i in &points {
            let p = self.splats.position[i as usize];
            let o = usize::from(p[0] >= mid[0]) | usize::from(p[1] >= mid[1]) << 1 | usize::from(p[2] >= mid[2]) << 2;
            octants[o].push(i);
        }
        let mut groups: Vec<Vec<u32>> = octants.into_iter().filter(|g| !g.is_empty()).collect();
        if groups.len() < 2 {
            // Degenerate (coincident) positions: split at the median along the longest axis.
            let axis = (0..3).max_by(|&a, &b| (hi[a] - lo[a]).total_cmp(&(hi[b] - lo[b])).then(b.cmp(&a))).unwrap_or(0);
            let splats = self.splats;
            points.sort_by(|&a, &b| {
                splats.position[a as usize][axis].total_cmp(&splats.position[b as usize][axis]).then(a.cmp(&b))
            });
            let upper = points.split_off(points.len() / 2);
            groups = vec![points, upper];
        }
        let mut children = Vec::with_capacity(groups.len());
        for group in groups {
            children.push(self.split(group, depth + 1)?);
        }
        self.nodes[id].children = children;
        Ok(id)
    }

    fn position_bounds(&self, points: &[u32]) -> ([f32; 3], [f32; 3]) {
        let mut lo = [f32::INFINITY; 3];
        let mut hi = [f32::NEG_INFINITY; 3];
        for &i in points {
            let p = self.splats.position[i as usize];
            for c in 0..3 {
                lo[c] = lo[c].min(p[c]);
                hi[c] = hi[c].max(p[c]);
            }
        }
        (lo, hi)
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
        let target = (child_total / 4).max(1);
        debug_assert!(target < child_total);
        // Each selected splat stands in for `leaves / target` original splats of the subtree, so
        // its volume grows by that factor (radius by the cube root). Using the children's LOD
        // counts instead would under-size every level >= 2 and leave coarse roots sparse.
        let boost = scale_boost(leaves.len(), target);
        let selected = self.select(&leaves, target);
        self.nodes[id].content = selected.into_iter().map(|i| (i, boost)).collect();
        self.nodes[id].level = 1 + children.iter().map(|&c| self.nodes[c].level).max().unwrap_or(0);
        self.set_bounds(id, &children);
        Ok(leaves)
    }

    /// Importance-ranked, voxel-stratified selection of `target` splats.
    fn select(&self, candidates: &[u32], target: usize) -> Vec<u32> {
        let (lo, hi) = self.position_bounds(candidates);
        let grid = (target as f64).cbrt().ceil().max(1.0) as usize;
        let cell = |i: u32| -> usize {
            let p = self.splats.position[i as usize];
            let mut id = 0;
            for c in (0..3).rev() {
                let extent = (hi[c] - lo[c]) as f64;
                let k = if extent > 0.0 { (((p[c] - lo[c]) as f64 / extent) * grid as f64) as usize } else { 0 };
                id = id * grid + k.min(grid - 1);
            }
            id
        };
        let mut ranked: Vec<(usize, f64, u32)> =
            candidates.iter().map(|&i| (cell(i), importance(self.splats, i as usize), i)).collect();
        // Order inside each voxel by importance, then interleave voxels by rank.
        ranked.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
        let mut keyed: Vec<(usize, f64, u32)> = Vec::with_capacity(ranked.len());
        let mut rank = 0;
        for (j, entry) in ranked.iter().enumerate() {
            rank = if j > 0 && ranked[j - 1].0 == entry.0 { rank + 1 } else { 0 };
            keyed.push((rank, entry.1, entry.2));
        }
        keyed.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
        keyed.truncate(target);
        let mut chosen: Vec<u32> = keyed.into_iter().map(|e| e.2).collect();
        chosen.sort_unstable();
        chosen
    }

    fn set_bounds(&mut self, id: usize, children: &[usize]) {
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        for &(i, boost) in &self.nodes[id].content {
            let p = self.splats.position[i as usize];
            let r = radius(self.splats, i as usize, boost);
            for c in 0..3 {
                min[c] = min[c].min(p[c] as f64 - r);
                max[c] = max[c].max(p[c] as f64 + r);
            }
        }
        for &child in children {
            for c in 0..3 {
                min[c] = min[c].min(self.nodes[child].min[c]);
                max[c] = max[c].max(self.nodes[child].max[c]);
            }
        }
        self.nodes[id].min = min;
        self.nodes[id].max = max;
    }
}

/// Log-scale boost of a coarse LOD splat standing in for `subtree_leaves / target` leaf splats.
pub fn scale_boost(subtree_leaves: usize, target: usize) -> f32 {
    ((subtree_leaves as f64 / target.max(1) as f64).cbrt()).ln() as f32
}

/// Builds the hierarchical REPLACE LOD tree (node 0 is the root).
pub fn build_lod_tree(splats: &Splats, leaf_capacity: usize, ctx: &OptimizeContext) -> Result<Vec<LodNode>> {
    let mut builder = LodBuilder { splats, leaf_capacity: leaf_capacity.max(2), nodes: Vec::new(), ctx };
    builder.split((0..splats.len() as u32).collect(), 0)?;
    ctx.progress.report(Stage::Index, 1, 1);
    builder.coarsen(0)?;
    ctx.progress.report(Stage::Simplify, 1, 1);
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

/// Tunables for the SOG pipeline.
#[derive(Clone, Debug)]
pub struct SogOptions {
    pub mode: SogMode,
    /// Leaves hold up to `4 * min_node_splats` splats (default 16 384 -> 65 536).
    pub min_node_splats: usize,
    /// Maximum splats per streamed SOG chunk file.
    pub max_file_splats: usize,
    /// Maximum shN palette entries.
    pub sh_palette: usize,
}

impl Default for SogOptions {
    fn default() -> Self {
        Self { mode: SogMode::Bundle, min_node_splats: 16_384, max_file_splats: DEFAULT_MAX_FILE_SPLATS, sh_palette: MAX_PALETTE }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SogDetails {
    mode: SogMode,
    splats: usize,
    dropped_non_finite: usize,
    sh_bands: usize,
    lod_levels: usize,
    files: usize,
    lod_splats: usize,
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

/// Encodes the Streamed SOG layout in memory.
pub fn encode_streamed(splats: &Splats, options: &SogOptions, ctx: &OptimizeContext) -> Result<StreamedOutput> {
    let leaf_capacity = options.min_node_splats.max(1).saturating_mul(4);
    let nodes = build_lod_tree(splats, leaf_capacity, ctx)?;
    // Pack node runs per level, in pre-order, into chunk files.
    let mut order = Vec::new();
    let mut stack = vec![0usize];
    while let Some(id) = stack.pop() {
        order.push(id);
        stack.extend(nodes[id].children.iter().rev());
    }
    let lod_levels = nodes[0].level + 1;
    let capacity = options.max_file_splats.clamp(1, MAX_BUNDLE_SPLATS);
    let mut files: Vec<(usize, Vec<usize>, usize)> = Vec::new(); // level, nodes, splat count
    let mut ranges = vec![(0usize, 0usize); nodes.len()]; // file, offset
    for level in 0..lod_levels {
        let mut current: Option<usize> = None;
        for &id in order.iter().filter(|&&id| nodes[id].level == level) {
            let count = nodes[id].content.len();
            if count > MAX_BUNDLE_SPLATS {
                return Err(OptimizerError::TooLarge(format!("LOD node with {count} splats exceeds one SOG chunk")));
            }
            let fits = current.is_some_and(|f| files[f].2 + count <= capacity);
            if !fits {
                files.push((level, Vec::new(), 0));
                current = Some(files.len() - 1);
            }
            let f = current.unwrap_or_default();
            ranges[id] = (f, files[f].2);
            files[f].1.push(id);
            files[f].2 += count;
        }
    }
    let mut per_level = BTreeMap::<usize, usize>::new();
    let names: Vec<String> = files
        .iter()
        .map(|(level, _, _)| {
            let k = per_level.entry(*level).or_default();
            *k += 1;
            format!("lod{level}_{}", *k - 1)
        })
        .collect();
    let encoded_count = AtomicU64::new(0);
    let total = files.len() as u64;
    let encoded: Vec<Result<SogFiles>> = files
        .par_iter()
        .map(|(_, members, count)| {
            ctx.cancel.check()?;
            let mut chunk = Splats::with_capacity(splats.coefficients, *count);
            for &id in members {
                for &(i, boost) in &nodes[id].content {
                    chunk.push_from(splats, i as usize, boost);
                }
            }
            let files = encode_sog(&chunk, options.sh_palette, &ctx.cancel)?;
            ctx.progress.report(Stage::Encode, encoded_count.fetch_add(1, Ordering::Relaxed) + 1, total);
            Ok(files)
        })
        .collect();
    let mut out = Vec::new();
    for (name, sog) in names.iter().zip(encoded) {
        for (file, bytes) in sog?.files {
            out.push((format!("{name}/{file}"), bytes));
        }
    }
    fn tree(nodes: &[LodNode], ranges: &[(usize, usize)], id: usize) -> Value {
        let node = &nodes[id];
        let (file, offset) = ranges[id];
        let mut value = json!({
            "bound": { "min": node.min, "max": node.max },
            "level": node.level,
            "lods": { node.level.to_string(): { "file": file, "offset": offset, "count": node.content.len() } },
        });
        if !node.children.is_empty() {
            value["children"] = Value::Array(node.children.iter().map(|&c| tree(nodes, ranges, c)).collect());
        }
        value
    }
    let lod_meta = json!({
        "version": 1,
        "lodLevels": lod_levels,
        "hierarchical": true,
        "filenames": names.iter().map(|n| format!("{n}/meta.json")).collect::<Vec<_>>(),
        "tree": tree(&nodes, &ranges, 0),
    });
    out.insert(
        0,
        ("lod-meta.json".to_string(), serde_json::to_vec(&lod_meta).map_err(|e| OptimizerError::Encode(e.to_string()))?),
    );
    Ok(StreamedOutput {
        files: out,
        lod_meta,
        nodes: nodes.len(),
        lod_levels,
        max_depth: nodes.iter().map(|n| n.depth).max().unwrap_or(0),
        chunk_files: files.len(),
        lod_splats: nodes.iter().map(|n| n.content.len()).sum(),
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
    ctx.progress.report(Stage::Read, 0, 1);
    let mut report = OptimizeReport::new(Pipeline::Sog, input, output);
    let details;
    match options.mode {
        SogMode::Bundle => {
            let partial = PartialFile::new(output, ctx.force)?;
            let (splats, dropped) = read_ply_cancellable(&crate::read_input(input)?, &ctx.cancel)?;
            ctx.cancel.check()?;
            let bytes = encode_bundle_cancellable(&splats, options, &ctx.cancel)?;
            ctx.cancel.check()?;
            ctx.progress.report(Stage::Write, 0, 1);
            partial.write_all(&bytes)?;
            partial.commit()?;
            report.items = splats.len() as u64;
            report.nodes = 1;
            details = SogDetails {
                mode: options.mode,
                splats: splats.len(),
                dropped_non_finite: dropped,
                sh_bands: splats.bands(),
                lod_levels: 1,
                files: 1,
                lod_splats: splats.len(),
            };
            if dropped > 0 {
                report.warnings.push(format!("dropped {dropped} splats with non-finite values"));
            }
        }
        SogMode::Streamed => {
            let partial = PartialDir::new(output, ctx.force)?;
            let (splats, dropped) = read_ply_cancellable(&crate::read_input(input)?, &ctx.cancel)?;
            ctx.cancel.check()?;
            let streamed = encode_streamed(&splats, options, ctx)?;
            ctx.progress.report(Stage::Write, 0, streamed.files.len() as u64);
            for (i, (name, bytes)) in streamed.files.iter().enumerate() {
                ctx.cancel.check()?;
                partial.write(name, bytes)?;
                ctx.progress.report(Stage::Write, i as u64 + 1, streamed.files.len() as u64);
            }
            ctx.progress.report(Stage::Finalize, 0, 1);
            partial.commit()?;
            report.items = splats.len() as u64;
            report.nodes = streamed.nodes as u64;
            report.max_depth = streamed.max_depth as u32;
            details = SogDetails {
                mode: options.mode,
                splats: splats.len(),
                dropped_non_finite: dropped,
                sh_bands: splats.bands(),
                lod_levels: streamed.lod_levels,
                files: streamed.chunk_files,
                lod_splats: streamed.lod_splats,
            };
            if dropped > 0 {
                report.warnings.push(format!("dropped {dropped} splats with non-finite values"));
            }
        }
    }
    ctx.progress.report(Stage::Done, 1, 1);
    report.output_bytes = crate::output_size(output);
    report.details = serde_json::to_value(&details).map_err(|e| OptimizerError::Encode(e.to_string()))?;
    report.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let (centroids, labels) = sh_palette(&vectors, 9, 100);
        assert_eq!(centroids, vectors);
        assert_eq!(labels, (0..10).collect::<Vec<u16>>());
        let vectors: Vec<f32> = (0..9 * 1000).map(|i| ((i * 7919) % 1013) as f32).collect();
        let (centroids, labels) = sh_palette(&vectors, 9, 64);
        assert_eq!(centroids.len(), 64 * 9);
        assert!(labels.iter().all(|&l| l < 64));
        assert_eq!(sh_palette(&vectors, 9, 64), (centroids, labels));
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
        let nodes = build_lod_tree(&splats, 40, &ctx).unwrap();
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
        assert!(radius(&splats, 0, 0.0) <= 3.0 * (MAX_LOG_SCALE as f64).exp());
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
