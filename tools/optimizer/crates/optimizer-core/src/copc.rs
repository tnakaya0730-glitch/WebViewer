//! LAS/LAZ (LAS 1.2-1.4, PDRF 0-3 and 6-8) to COPC 1.0 (`.copc.laz`).
//!
//! Layout written (all offsets absolute):
//! * 375 B LAS 1.4 public header (legacy counts 0, `u64` count @247, PDRF | 0x80, WKT bit 4).
//! * VLR #1 COPC Info (`copc`/1, 160 B payload @429..589), VLR #2 LASzip (`laszip encoded`/22204,
//!   compressor 3, variable chunks `u32::MAX`, explicit LAZ v3 items), then optional WKT / Extra Bytes VLRs.
//! * `pointOffset`: `i64` chunk-table offset, then one independent LAZ v3 layered chunk per octree node.
//! * Variable-size LAZ chunk table, then the `copc`/1000 hierarchy EVLR (32 B entries).

use std::collections::BTreeMap;
use std::io::{Cursor, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use laz::las::{Point6, Point7, Point8};
use laz::laszip::{ChunkTable, ChunkTableEntry};
use laz::record::{LayeredPointRecordCompressor, LayeredPointRecordDecompressor, RecordCompressor, RecordDecompressor};
use laz::{LasZipDecompressor, LazItem, LazItemRecordBuilder, LazItemType, LazVlr, LazVlrBuilder};
use rayon::prelude::*;
use serde::Serialize;

use crate::atomic::PartialFile;
use crate::{CancelToken, OptimizeContext, OptimizeReport, OptimizerError, Pipeline, Result, Stage};

/// LAS 1.4 public header size.
pub const HEADER_SIZE: usize = 375;
/// End of the COPC Info VLR, the minimum point data offset.
pub const COPC_INFO_END: usize = 589;
/// Voxel grid resolution per node (`spacing = 2 * halfsize / VOXEL_GRID`).
pub const VOXEL_GRID: u32 = 128;
/// Deepest octree level (`d <= 31`); deeper points stay in an overfull leaf.
pub const MAX_DEPTH: u32 = 31;
/// Maximum uncompressed bytes per node (`point_count * record_length`).
pub const MAX_NODE_BYTES: u64 = 256 * 1024 * 1024;
/// Default in-memory point limit.
pub const DEFAULT_MAX_POINTS: u64 = 50_000_000;
const COPC_USER: &str = "copc";
const PROJECTION_USER: &str = "LASF_Projection";
const SPEC_USER: &str = "LASF_Spec";
/// Records decompressed or normalized between two cancellation checks.
const CANCEL_BLOCK: usize = 1 << 16;

/// Tunables for the COPC pipeline.
#[derive(Clone, Debug)]
pub struct CopcOptions {
    /// Refuse inputs with more points than this (in-memory processing).
    pub max_points: u64,
    /// Nodes with at most this many remaining points become leaves.
    pub leaf_capacity: usize,
}

impl Default for CopcOptions {
    fn default() -> Self {
        Self { max_points: DEFAULT_MAX_POINTS, leaf_capacity: 100_000 }
    }
}

/// Size of a PDRF 6/7/8 record without extra bytes.
pub fn base_record_length(pdrf: u8) -> Option<u16> {
    match pdrf {
        6 => Some(30),
        7 => Some(36),
        8 => Some(38),
        _ => None,
    }
}

/// Explicit LAZ v3 layered items (`Point14`/`RGB14`/`RGBNIR14`/`Byte14`, version 3, never 4):
/// `laz-perf`'s `ChunkDecoder` only implements the v3 layered decoders.
pub fn laz_items(pdrf: u8, extra_bytes: u16) -> Result<Vec<LazItem>> {
    let items = match pdrf {
        6 => LazItemRecordBuilder::version_3_of::<Point6>(extra_bytes),
        7 => LazItemRecordBuilder::version_3_of::<Point7>(extra_bytes),
        8 => LazItemRecordBuilder::version_3_of::<Point8>(extra_bytes),
        _ => return Err(OptimizerError::UnsupportedInput(format!("COPC point format {pdrf}"))),
    };
    debug_assert!(items.iter().all(|item| item.version() == 3));
    debug_assert!(items.iter().all(|item| matches!(
        item.item_type(),
        LazItemType::Point14 | LazItemType::RGB14 | LazItemType::RGBNIR14 | LazItemType::Byte14(_)
    )));
    Ok(items)
}

/// Compresses records into one independent LAZ v3 layered chunk (no 8-byte prefix).
pub fn compress_chunk(items: &Vec<LazItem>, records: &[u8]) -> Result<Vec<u8>> {
    let mut compressor = LayeredPointRecordCompressor::new(Cursor::new(Vec::new()));
    compressor.set_fields_from(items)?;
    let size = compressor.record_size();
    if size == 0 || records.is_empty() || !records.len().is_multiple_of(size) {
        return Err(OptimizerError::Laz(format!("chunk of {} bytes is not a multiple of {size}", records.len())));
    }
    for record in records.chunks_exact(size) {
        compressor.compress_next(record).map_err(|e| OptimizerError::Laz(e.to_string()))?;
    }
    compressor.done().map_err(|e| OptimizerError::Laz(e.to_string()))?;
    Ok(compressor.into_inner().into_inner())
}

/// Decompresses one independent LAZ v3 layered chunk.
pub fn decompress_chunk(items: &Vec<LazItem>, chunk: &[u8], count: usize) -> Result<Vec<u8>> {
    let mut decompressor = LayeredPointRecordDecompressor::new(Cursor::new(chunk));
    decompressor.set_fields_from(items)?;
    let size = decompressor.record_size();
    let mut out = vec![0u8; size * count];
    for record in out.chunks_exact_mut(size) {
        decompressor.decompress_next(record).map_err(|e| OptimizerError::Laz(e.to_string()))?;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Little-endian helpers
// ---------------------------------------------------------------------------------------------

fn bad(message: impl Into<String>) -> OptimizerError {
    OptimizerError::InvalidInput(message.into())
}

fn slice(bytes: &[u8], at: usize, len: usize) -> Result<&[u8]> {
    at.checked_add(len).and_then(|end| bytes.get(at..end)).ok_or_else(|| bad("LAS file is truncated"))
}
fn rd_u8(b: &[u8], at: usize) -> Result<u8> {
    Ok(slice(b, at, 1)?[0])
}
fn rd_u16(b: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(slice(b, at, 2)?.try_into().unwrap_or_default()))
}
fn rd_u32(b: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(slice(b, at, 4)?.try_into().unwrap_or_default()))
}
fn rd_u64(b: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(slice(b, at, 8)?.try_into().unwrap_or_default()))
}
fn rd_f64(b: &[u8], at: usize) -> Result<f64> {
    Ok(f64::from_le_bytes(slice(b, at, 8)?.try_into().unwrap_or_default()))
}
fn rd_text(b: &[u8], at: usize, len: usize) -> Result<String> {
    let raw = slice(b, at, len)?;
    let end = raw.iter().position(|&c| c == 0).unwrap_or(raw.len());
    Ok(String::from_utf8_lossy(&raw[..end]).trim().to_string())
}
fn put_text(out: &mut Vec<u8>, text: &str, len: usize) {
    let mut field = vec![0u8; len];
    let bytes = text.as_bytes();
    field[..bytes.len().min(len)].copy_from_slice(&bytes[..bytes.len().min(len)]);
    out.extend_from_slice(&field);
}
fn le16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn le32i(b: &[u8], at: usize) -> i32 {
    i32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
fn le64f(b: &[u8], at: usize) -> f64 {
    f64::from_le_bytes(b[at..at + 8].try_into().unwrap_or_default())
}

// ---------------------------------------------------------------------------------------------
// Input reading and PDRF normalization
// ---------------------------------------------------------------------------------------------

/// A variable length record (or EVLR) of the input file.
#[derive(Clone, Debug)]
pub struct Vlr {
    pub user_id: String,
    pub record_id: u16,
    pub description: String,
    pub data: Vec<u8>,
}

/// Parsed input point cloud, normalized to PDRF 6/7/8.
pub struct PointCloud {
    pub source_version: (u8, u8),
    pub source_format: u8,
    pub pdrf: u8,
    pub record_length: u16,
    pub extra_bytes: u16,
    pub count: usize,
    pub scale: [f64; 3],
    pub offset: [f64; 3],
    pub file_source_id: u16,
    pub gps_standard_time: bool,
    pub guid: [u8; 16],
    pub creation: (u16, u16),
    /// Normalized records (`count * record_length` bytes).
    pub records: Vec<u8>,
    pub wkt: Option<Vec<u8>>,
    pub extra_bytes_vlr: Option<Vec<u8>>,
    pub rgb_scaled: bool,
    pub warnings: Vec<String>,
}

fn read_vlrs(bytes: &[u8], mut at: usize, count: u32, limit: usize) -> Result<Vec<Vlr>> {
    let mut vlrs = Vec::new();
    for _ in 0..count {
        if at + 54 > limit {
            return Err(bad("VLR exceeds the point data offset"));
        }
        let len = rd_u16(bytes, at + 20)? as usize;
        vlrs.push(Vlr {
            user_id: rd_text(bytes, at + 2, 16)?,
            record_id: rd_u16(bytes, at + 18)?,
            description: rd_text(bytes, at + 22, 32)?,
            data: slice(bytes, at + 54, len)?.to_vec(),
        });
        at += 54 + len;
    }
    Ok(vlrs)
}

fn read_evlrs(bytes: &[u8], mut at: usize, count: u32) -> Result<Vec<Vlr>> {
    let mut vlrs = Vec::new();
    for _ in 0..count {
        let len = usize::try_from(rd_u64(bytes, at + 20)?).map_err(|_| bad("EVLR too large"))?;
        vlrs.push(Vlr {
            user_id: rd_text(bytes, at + 2, 16)?,
            record_id: rd_u16(bytes, at + 18)?,
            description: rd_text(bytes, at + 28, 32)?,
            data: slice(bytes, at + 60, len)?.to_vec(),
        });
        at += 60 + len;
    }
    Ok(vlrs)
}

/// Reads LAS/LAZ bytes and normalizes them to PDRF 6/7/8 records.
pub fn read_point_cloud(bytes: &[u8], max_points: u64) -> Result<PointCloud> {
    read_point_cloud_cancellable(bytes, max_points, &CancelToken::new())
}

/// [`read_point_cloud`] observing `cancel` every 65 536 records while decompressing and normalizing.
pub fn read_point_cloud_cancellable(bytes: &[u8], max_points: u64, cancel: &CancelToken) -> Result<PointCloud> {
    if bytes.len() < 227 || &bytes[0..4] != b"LASF" {
        return Err(bad("not a LAS/LAZ file (missing LASF signature)"));
    }
    let version = (rd_u8(bytes, 24)?, rd_u8(bytes, 25)?);
    if version.0 != 1 || !(2..=4).contains(&version.1) {
        return Err(OptimizerError::UnsupportedInput(format!("LAS version {}.{} (1.2-1.4 supported)", version.0, version.1)));
    }
    let header_size = rd_u16(bytes, 94)? as usize;
    let point_offset = rd_u32(bytes, 96)? as usize;
    let vlr_count = rd_u32(bytes, 100)?;
    let raw_format = rd_u8(bytes, 104)?;
    let compressed = raw_format & 0xC0 != 0;
    let format = raw_format & 0x3F;
    let record_length = rd_u16(bytes, 105)?;
    let legacy_count = rd_u32(bytes, 107)? as u64;
    let count = if version.1 >= 4 && header_size >= 375 {
        match rd_u64(bytes, 247)? {
            0 => legacy_count,
            n => n,
        }
    } else {
        legacy_count
    };
    let base_in = match format {
        0 => 20,
        1 => 28,
        2 => 26,
        3 => 34,
        6 => 30,
        7 => 36,
        8 => 38,
        4 | 5 | 9 | 10 => {
            return Err(OptimizerError::UnsupportedInput(format!(
                "point format {format} (waveform PDRF 4/5/9/10 cannot be written to COPC)"
            )));
        }
        other => return Err(OptimizerError::UnsupportedInput(format!("unknown point format {other}"))),
    };
    if record_length < base_in {
        return Err(bad(format!("record length {record_length} is too short for point format {format}")));
    }
    if count == 0 {
        return Err(bad("the input contains no points"));
    }
    if count > u32::MAX as u64 {
        // Octree point indices are `u32`.
        return Err(OptimizerError::TooLarge(format!("{count} points exceed the {} point limit", u32::MAX)));
    }
    if count > max_points {
        return Err(OptimizerError::TooLarge(format!(
            "{count} points exceed the in-memory limit of {max_points} (about {} MiB of RAM would be needed); \
             split the input or raise --max-points",
            count * (record_length as u64 * 3 + 16) / (1024 * 1024)
        )));
    }
    let count = count as usize;
    let extra_bytes = record_length - base_in;
    let scale = [rd_f64(bytes, 131)?, rd_f64(bytes, 139)?, rd_f64(bytes, 147)?];
    let offset = [rd_f64(bytes, 155)?, rd_f64(bytes, 163)?, rd_f64(bytes, 171)?];
    if !scale.iter().all(|s| s.is_finite() && *s > 0.0) || !offset.iter().all(|o| o.is_finite()) {
        return Err(bad("invalid scale or offset"));
    }
    if point_offset < header_size || point_offset > bytes.len() {
        return Err(bad("invalid offset to point data"));
    }
    let mut vlrs = read_vlrs(bytes, header_size, vlr_count, point_offset)?;
    if version.1 >= 4 && header_size >= 375 {
        let evlr_start = rd_u64(bytes, 235)? as usize;
        let evlr_count = rd_u32(bytes, 243)?;
        if evlr_count > 0 && evlr_start >= point_offset {
            vlrs.extend(read_evlrs(bytes, evlr_start, evlr_count)?);
        }
    }

    let raw = if compressed {
        let vlr = vlrs
            .iter()
            .find(|v| v.user_id == LazVlr::USER_ID && v.record_id == LazVlr::RECORD_ID)
            .ok_or_else(|| bad("compressed point format without a LASzip VLR"))?;
        let laz_vlr = LazVlr::from_buffer(&vlr.data)?;
        if laz_vlr.items_size() != record_length as u64 {
            return Err(bad("LASzip items do not match the record length"));
        }
        let mut cursor = Cursor::new(bytes);
        cursor.seek(SeekFrom::Start(point_offset as u64)).map_err(|e| OptimizerError::Laz(e.to_string()))?;
        let mut decompressor = LasZipDecompressor::new(cursor, laz_vlr)?;
        let mut out = vec![0u8; count * record_length as usize];
        for block in out.chunks_mut(CANCEL_BLOCK * record_length as usize) {
            cancel.check()?;
            decompressor.decompress_many(block).map_err(|e| OptimizerError::Laz(e.to_string()))?;
        }
        out
    } else {
        slice(bytes, point_offset, count * record_length as usize).map_err(|_| bad("point data is truncated"))?.to_vec()
    };

    let mut warnings = Vec::new();
    let wkt = vlrs.iter().find(|v| v.user_id == PROJECTION_USER && v.record_id == 2112).map(|v| v.data.clone());
    let wkt = match wkt {
        Some(data) if data.len() > u16::MAX as usize => {
            warnings.push("WKT exceeds the VLR size limit and was dropped".to_string());
            None
        }
        other => other,
    };
    if wkt.is_none() && vlrs.iter().any(|v| v.user_id == PROJECTION_USER && (34735..=34737).contains(&v.record_id)) {
        warnings.push("input has only GeoTIFF projection keys; COPC requires WKT, so the CRS was not copied".to_string());
    }
    let extra_bytes_vlr = vlrs
        .iter()
        .find(|v| v.user_id == SPEC_USER && v.record_id == 4)
        .map(|v| v.data.clone())
        .filter(|data| data.len() <= u16::MAX as usize && extra_bytes > 0);

    let pdrf = match format {
        0 | 1 | 6 => 6,
        2 | 3 | 7 => 7,
        _ => 8,
    };
    let out_length = base_record_length(pdrf).unwrap_or(30) + extra_bytes;
    let in_len = record_length as usize;
    let out_len = out_length as usize;
    cancel.check()?;
    let mut records = vec![0u8; count * out_len];
    records.par_chunks_mut(out_len * CANCEL_BLOCK).zip(raw.par_chunks(in_len * CANCEL_BLOCK)).try_for_each(|(out, src)| {
        cancel.check()?;
        for (out, src) in out.chunks_exact_mut(out_len).zip(src.chunks_exact(in_len)) {
            normalize_record(format, src, out, base_in as usize, extra_bytes as usize);
        }
        Ok::<(), OptimizerError>(())
    })?;
    drop(raw);
    cancel.check()?;
    let mut rgb_scaled = false;
    if pdrf != 6 {
        let max = records
            .par_chunks(out_len)
            .map(|r| {
                let rgb = (0..3).map(|i| le16(r, 30 + 2 * i)).max().unwrap_or(0);
                if pdrf == 8 { rgb.max(le16(r, 36)) } else { rgb }
            })
            .max()
            .unwrap_or(0);
        if max <= 255 {
            rgb_scaled = true;
            let fields = if pdrf == 8 { 4 } else { 3 };
            records.par_chunks_mut(out_len).for_each(|r| {
                for i in 0..fields {
                    let at = 30 + 2 * i;
                    let value = le16(r, at) * 257;
                    r[at..at + 2].copy_from_slice(&value.to_le_bytes());
                }
            });
        }
    }

    let mut guid = [0u8; 16];
    guid.copy_from_slice(slice(bytes, 8, 16)?);
    Ok(PointCloud {
        source_version: version,
        source_format: format,
        pdrf,
        record_length: out_length,
        extra_bytes,
        count,
        scale,
        offset,
        file_source_id: rd_u16(bytes, 4)?,
        gps_standard_time: rd_u16(bytes, 6)? & 1 != 0,
        guid,
        creation: (rd_u16(bytes, 90)?, rd_u16(bytes, 92)?),
        records,
        wkt,
        extra_bytes_vlr,
        rgb_scaled,
        warnings,
    })
}

/// Converts one record of `format` to PDRF 6/7/8 layout (extra bytes appended).
fn normalize_record(format: u8, src: &[u8], out: &mut [u8], base_in: usize, extra: usize) {
    if format >= 6 {
        out.copy_from_slice(src);
        return;
    }
    out[0..14].copy_from_slice(&src[0..14]); // X, Y, Z, intensity
    let bits = src[14];
    let return_number = bits & 0x07;
    let returns = (bits >> 3) & 0x07;
    out[14] = return_number | returns << 4;
    let class_byte = src[15];
    // classification flags (synthetic, key-point, withheld) -> bits 0..2; scan direction and edge keep bits 6, 7.
    out[15] = (class_byte >> 5) & 0x07 | bits & 0xC0;
    out[16] = class_byte & 0x1F;
    out[17] = src[17]; // user data
    let angle_degrees = src[16] as i8 as f64;
    let angle = (angle_degrees / 0.006).round().clamp(-30_000.0, 30_000.0) as i16;
    out[18..20].copy_from_slice(&angle.to_le_bytes());
    out[20..22].copy_from_slice(&src[18..20]); // point source id
    let gps = if format == 1 || format == 3 { le64f(src, 20) } else { 0.0 };
    out[22..30].copy_from_slice(&gps.to_le_bytes());
    let rgb_at = match format {
        2 => Some(20),
        3 => Some(28),
        _ => None,
    };
    if let Some(at) = rgb_at {
        out[30..36].copy_from_slice(&src[at..at + 6]);
    }
    let out_base = out.len() - extra;
    out[out_base..].copy_from_slice(&src[base_in..base_in + extra]);
}

// ---------------------------------------------------------------------------------------------
// ADD octree
// ---------------------------------------------------------------------------------------------

/// Octree node key `(depth, x, y, z)`; ordering is the on-disk chunk order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct NodeKey {
    pub d: i32,
    pub x: i32,
    pub y: i32,
    pub z: i32,
}

impl NodeKey {
    pub const ROOT: NodeKey = NodeKey { d: 0, x: 0, y: 0, z: 0 };

    fn child(self, octant: usize) -> NodeKey {
        NodeKey {
            d: self.d + 1,
            x: self.x * 2 + (octant & 1) as i32,
            y: self.y * 2 + (octant >> 1 & 1) as i32,
            z: self.z * 2 + (octant >> 2 & 1) as i32,
        }
    }
}

/// Root cube of the octree.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Cube {
    pub center: [f64; 3],
    pub halfsize: f64,
}

impl Cube {
    /// Same formula as `copcBounds` in `copcLoader.ts`.
    pub fn bounds(&self, key: NodeKey) -> ([f64; 3], [f64; 3]) {
        let size = 2.0 * self.halfsize / 2f64.powi(key.d);
        let min = [
            self.center[0] - self.halfsize + key.x as f64 * size,
            self.center[1] - self.halfsize + key.y as f64 * size,
            self.center[2] - self.halfsize + key.z as f64 * size,
        ];
        (min, [min[0] + size, min[1] + size, min[2] + size])
    }

    fn enclosing(min: [f64; 3], max: [f64; 3], scale: [f64; 3]) -> Cube {
        let center = [(min[0] + max[0]) / 2.0, (min[1] + max[1]) / 2.0, (min[2] + max[2]) / 2.0];
        let extent = (0..3).map(|i| (max[i] - min[i]) / 2.0).fold(0.0f64, f64::max);
        let floor = scale.iter().copied().fold(0.0f64, f64::max);
        let mut halfsize = extent.max(floor) * (1.0 + 1e-9) + floor * 1e-3;
        loop {
            let cube = Cube { center, halfsize };
            let (lo, hi) = cube.bounds(NodeKey::ROOT);
            if (0..3).all(|i| lo[i] <= min[i] && max[i] <= hi[i]) {
                return cube;
            }
            halfsize *= 1.0 + 1e-6;
        }
    }
}

/// Octree nodes with the indices of the points they store.
type NodeList = Vec<(NodeKey, Vec<u32>)>;

struct Builder<'a> {
    positions: &'a [[f64; 3]],
    cube: Cube,
    leaf_capacity: usize,
    record_length: u64,
    ctx: &'a OptimizeContext,
    assigned: AtomicU64,
    total: u64,
}

impl Builder<'_> {
    fn build(&self, key: NodeKey, points: Vec<u32>) -> Result<NodeList> {
        self.ctx.cancel.check()?;
        let depth = key.d as u32;
        if points.len() <= self.leaf_capacity || depth >= MAX_DEPTH {
            return self.finish(key, points);
        }
        let (min, max) = self.cube.bounds(key);
        let voxel = (max[0] - min[0]) / VOXEL_GRID as f64;
        let child = self.cube.bounds(key.child(7)).0; // midpoint planes (upper child minimum)
        let grid = VOXEL_GRID as usize;
        let mut occupied = vec![0u64; grid * grid * grid / 64];
        let mut kept = Vec::new();
        let mut children: [Vec<u32>; 8] = Default::default();
        for &index in &points {
            let p = self.positions[index as usize];
            let cell = |axis: usize| (((p[axis] - min[axis]) / voxel).floor().max(0.0) as usize).min(grid - 1);
            let id = cell(0) + grid * (cell(1) + grid * cell(2));
            let (word, bit) = (id / 64, 1u64 << (id % 64));
            if occupied[word] & bit == 0 {
                occupied[word] |= bit;
                kept.push(index);
            } else {
                let octant =
                    usize::from(p[0] >= child[0]) | usize::from(p[1] >= child[1]) << 1 | usize::from(p[2] >= child[2]) << 2;
                children[octant].push(index);
            }
        }
        drop(points);
        let mut nodes = self.finish(key, kept)?;
        let subtrees: Vec<Result<NodeList>> = children
            .into_par_iter()
            .enumerate()
            .filter(|(_, pts)| !pts.is_empty())
            .map(|(octant, pts)| self.build(key.child(octant), pts))
            .collect();
        for subtree in subtrees {
            nodes.extend(subtree?);
        }
        Ok(nodes)
    }

    fn finish(&self, key: NodeKey, points: Vec<u32>) -> Result<NodeList> {
        if points.len() as u64 * self.record_length > MAX_NODE_BYTES || points.len() > i32::MAX as usize {
            return Err(OptimizerError::TooLarge(format!(
                "octree node {key:?} holds {} points (more than 256 MiB) at the depth limit; \
                 the input has too many duplicate points",
                points.len()
            )));
        }
        let done = self.assigned.fetch_add(points.len() as u64, Ordering::Relaxed) + points.len() as u64;
        self.ctx.progress.report(Stage::Index, done, self.total);
        Ok(vec![(key, points)])
    }
}

/// Built octree: per-node point indices in key order.
pub struct Octree {
    pub cube: Cube,
    pub spacing: f64,
    pub nodes: BTreeMap<NodeKey, Vec<u32>>,
}

/// Builds the ADD octree: every point is stored in exactly one node.
pub fn build_octree(cloud: &PointCloud, options: &CopcOptions, ctx: &OptimizeContext) -> Result<(Octree, [f64; 3], [f64; 3])> {
    let len = cloud.record_length as usize;
    let positions: Vec<[f64; 3]> = cloud
        .records
        .par_chunks(len)
        .map(|r| std::array::from_fn(|i| le32i(r, 4 * i) as f64 * cloud.scale[i] + cloud.offset[i]))
        .collect();
    let (min, max) = positions
        .par_iter()
        .fold(
            || ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]),
            |(mut lo, mut hi), p| {
                for i in 0..3 {
                    lo[i] = lo[i].min(p[i]);
                    hi[i] = hi[i].max(p[i]);
                }
                (lo, hi)
            },
        )
        .reduce(
            || ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]),
            |a, b| (std::array::from_fn(|i| a.0[i].min(b.0[i])), std::array::from_fn(|i| a.1[i].max(b.1[i]))),
        );
    if !min.iter().chain(&max).all(|v| v.is_finite()) {
        return Err(bad("non-finite point coordinates"));
    }
    let cube = Cube::enclosing(min, max, cloud.scale);
    let builder = Builder {
        positions: &positions,
        cube,
        leaf_capacity: options.leaf_capacity.max(1),
        record_length: len as u64,
        ctx,
        assigned: AtomicU64::new(0),
        total: cloud.count as u64,
    };
    let nodes = builder.build(NodeKey::ROOT, (0..cloud.count as u32).collect())?;
    let nodes: BTreeMap<_, _> = nodes.into_iter().collect();
    let spacing = 2.0 * cube.halfsize / VOXEL_GRID as f64;
    Ok((Octree { cube, spacing, nodes }, min, max))
}

// ---------------------------------------------------------------------------------------------
// COPC writer
// ---------------------------------------------------------------------------------------------

fn vlr_header(out: &mut Vec<u8>, user: &str, record_id: u16, length: u16, description: &str) {
    out.extend_from_slice(&0u16.to_le_bytes());
    put_text(out, user, 16);
    out.extend_from_slice(&record_id.to_le_bytes());
    out.extend_from_slice(&length.to_le_bytes());
    put_text(out, description, 32);
}

/// Statistics of a written COPC file.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopcStats {
    pub points: u64,
    pub nodes: u64,
    pub max_depth: u32,
    pub point_format: u8,
    pub record_length: u16,
    pub source_format: u8,
    pub source_version: String,
    pub center: [f64; 3],
    pub halfsize: f64,
    pub spacing: f64,
    pub rgb_scaled_8_to_16: bool,
    pub has_wkt: bool,
}

/// Converts LAS/LAZ bytes into COPC bytes.
pub fn copc_from_bytes(bytes: &[u8], options: &CopcOptions, ctx: &OptimizeContext) -> Result<(Vec<u8>, CopcStats, Vec<String>)> {
    ctx.progress.report(Stage::Read, 0, 1);
    let cloud = read_point_cloud_cancellable(bytes, options.max_points, &ctx.cancel)?;
    ctx.cancel.check()?;
    ctx.progress.report(Stage::Normalize, 1, 1);
    let (tree, min, max) = build_octree(&cloud, options, ctx)?;
    ctx.cancel.check()?;
    let items = laz_items(cloud.pdrf, cloud.extra_bytes)?;
    let len = cloud.record_length as usize;
    let total = tree.nodes.len() as u64;
    let encoded = AtomicU64::new(0);
    let chunks: Vec<Result<Vec<u8>>> = tree
        .nodes
        .par_iter()
        .map(|(_, points)| {
            ctx.cancel.check()?;
            let mut records = Vec::with_capacity(points.len() * len);
            for &index in points {
                let at = index as usize * len;
                records.extend_from_slice(&cloud.records[at..at + len]);
            }
            let chunk = compress_chunk(&items, &records)?;
            ctx.progress.report(Stage::Encode, encoded.fetch_add(1, Ordering::Relaxed) + 1, total);
            Ok(chunk)
        })
        .collect();
    let chunks = chunks.into_iter().collect::<Result<Vec<_>>>()?;
    ctx.cancel.check()?;
    ctx.progress.report(Stage::Write, 0, 1);

    // GPS range and return histogram.
    let (gps_min, gps_max, by_return) = cloud
        .records
        .par_chunks(len)
        .fold(
            || (f64::INFINITY, f64::NEG_INFINITY, [0u64; 15]),
            |(lo, hi, mut returns), r| {
                let gps = le64f(r, 22);
                let n = (r[14] & 0x0F) as usize;
                if (1..=15).contains(&n) {
                    returns[n - 1] += 1;
                }
                (lo.min(gps), hi.max(gps), returns)
            },
        )
        .reduce(
            || (f64::INFINITY, f64::NEG_INFINITY, [0u64; 15]),
            |a, b| (a.0.min(b.0), a.1.max(b.1), std::array::from_fn(|i| a.2[i] + b.2[i])),
        );
    let (gps_min, gps_max) = if gps_min.is_finite() { (gps_min, gps_max) } else { (0.0, 0.0) };

    // VLRs.
    let laz_vlr = LazVlrBuilder::new(items).with_variable_chunk_size().build();
    let mut laz_payload = Vec::new();
    laz_vlr.write_to(&mut laz_payload).map_err(|e| OptimizerError::Laz(e.to_string()))?;
    let mut extra_vlrs = Vec::new();
    let mut vlr_count = 2u32;
    if let Some(wkt) = &cloud.wkt {
        vlr_header(&mut extra_vlrs, PROJECTION_USER, 2112, wkt.len() as u16, "OGC WKT");
        extra_vlrs.extend_from_slice(wkt);
        vlr_count += 1;
    }
    if let Some(eb) = &cloud.extra_bytes_vlr {
        vlr_header(&mut extra_vlrs, SPEC_USER, 4, eb.len() as u16, "Extra Bytes");
        extra_vlrs.extend_from_slice(eb);
        vlr_count += 1;
    }
    let point_offset = COPC_INFO_END + 54 + laz_payload.len() + extra_vlrs.len();

    // Chunk layout.
    let mut chunk_offsets = Vec::with_capacity(chunks.len());
    let mut at = point_offset as u64 + 8;
    for chunk in &chunks {
        chunk_offsets.push(at);
        at += chunk.len() as u64;
    }
    let chunk_table_offset = at;
    let mut table = ChunkTable::default();
    for (chunk, points) in chunks.iter().zip(tree.nodes.values()) {
        table.push(ChunkTableEntry { point_count: points.len() as u64, byte_count: chunk.len() as u64 });
    }
    let mut table_bytes = Vec::new();
    table.write_to(&mut table_bytes, &laz_vlr).map_err(|e| OptimizerError::Laz(e.to_string()))?;
    let evlr_start = chunk_table_offset + table_bytes.len() as u64;
    let hierarchy_size = tree.nodes.len() as u64 * 32;

    // Header.
    let mut out = Vec::with_capacity(evlr_start as usize + 60 + hierarchy_size as usize);
    out.extend_from_slice(b"LASF");
    out.extend_from_slice(&cloud.file_source_id.to_le_bytes());
    out.extend_from_slice(&((1u16 << 4) | u16::from(cloud.gps_standard_time)).to_le_bytes());
    out.extend_from_slice(&cloud.guid);
    out.extend_from_slice(&[1, 4]);
    put_text(&mut out, "WebViewer optimizer", 32);
    put_text(&mut out, concat!("webviewer-opt ", env!("CARGO_PKG_VERSION")), 32);
    out.extend_from_slice(&cloud.creation.0.to_le_bytes());
    out.extend_from_slice(&cloud.creation.1.to_le_bytes());
    out.extend_from_slice(&(HEADER_SIZE as u16).to_le_bytes());
    out.extend_from_slice(&(point_offset as u32).to_le_bytes());
    out.extend_from_slice(&vlr_count.to_le_bytes());
    out.push(cloud.pdrf | 0x80);
    out.extend_from_slice(&cloud.record_length.to_le_bytes());
    out.extend_from_slice(&[0u8; 4 + 20]); // legacy point count and legacy by-return counts
    for value in cloud.scale.iter().chain(&cloud.offset) {
        out.extend_from_slice(&value.to_le_bytes());
    }
    for axis in 0..3 {
        out.extend_from_slice(&max[axis].to_le_bytes());
        out.extend_from_slice(&min[axis].to_le_bytes());
    }
    out.extend_from_slice(&0u64.to_le_bytes()); // waveform data
    out.extend_from_slice(&evlr_start.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(cloud.count as u64).to_le_bytes());
    for value in by_return {
        out.extend_from_slice(&value.to_le_bytes());
    }
    debug_assert_eq!(out.len(), HEADER_SIZE);

    // VLR 1: COPC info.
    vlr_header(&mut out, COPC_USER, 1, 160, "COPC info");
    for value in tree.cube.center {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&tree.cube.halfsize.to_le_bytes());
    out.extend_from_slice(&tree.spacing.to_le_bytes());
    out.extend_from_slice(&(evlr_start + 60).to_le_bytes());
    out.extend_from_slice(&hierarchy_size.to_le_bytes());
    out.extend_from_slice(&gps_min.to_le_bytes());
    out.extend_from_slice(&gps_max.to_le_bytes());
    out.extend_from_slice(&[0u8; 88]);
    debug_assert_eq!(out.len(), COPC_INFO_END);

    // VLR 2: LASzip, then optional VLRs.
    vlr_header(&mut out, LazVlr::USER_ID, LazVlr::RECORD_ID, laz_payload.len() as u16, "https://laszip.org");
    out.extend_from_slice(&laz_payload);
    out.extend_from_slice(&extra_vlrs);
    debug_assert_eq!(out.len(), point_offset);

    // Point data.
    out.extend_from_slice(&(chunk_table_offset as i64).to_le_bytes());
    for chunk in &chunks {
        out.extend_from_slice(chunk);
    }
    out.extend_from_slice(&table_bytes);

    // Hierarchy EVLR.
    out.extend_from_slice(&0u16.to_le_bytes());
    put_text(&mut out, COPC_USER, 16);
    out.extend_from_slice(&1000u16.to_le_bytes());
    out.extend_from_slice(&hierarchy_size.to_le_bytes());
    put_text(&mut out, "EPT hierarchy", 32);
    for ((key, points), (offset, chunk)) in tree.nodes.iter().zip(chunk_offsets.iter().zip(&chunks)) {
        for value in [key.d, key.x, key.y, key.z] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&(chunk.len() as i32).to_le_bytes());
        out.extend_from_slice(&(points.len() as i32).to_le_bytes());
    }
    ctx.progress.report(Stage::Write, 1, 1);

    let stats = CopcStats {
        points: cloud.count as u64,
        nodes: tree.nodes.len() as u64,
        max_depth: tree.nodes.keys().map(|k| k.d as u32).max().unwrap_or(0),
        point_format: cloud.pdrf,
        record_length: cloud.record_length,
        source_format: cloud.source_format,
        source_version: format!("{}.{}", cloud.source_version.0, cloud.source_version.1),
        center: tree.cube.center,
        halfsize: tree.cube.halfsize,
        spacing: tree.spacing,
        rgb_scaled_8_to_16: cloud.rgb_scaled,
        has_wkt: cloud.wkt.is_some(),
    };
    Ok((out, stats, cloud.warnings))
}

/// Converts `input` (LAS/LAZ) into `output` (`.copc.laz`) atomically.
pub fn convert(input: &Path, output: &Path, options: &CopcOptions, ctx: &OptimizeContext) -> Result<OptimizeReport> {
    let started = Instant::now();
    let partial = PartialFile::new(output, ctx.force)?;
    let bytes = crate::read_input(input)?;
    let (copc, stats, warnings) = copc_from_bytes(&bytes, options, ctx)?;
    drop(bytes);
    ctx.cancel.check()?;
    partial.write_all(&copc)?;
    ctx.cancel.check()?;
    ctx.progress.report(Stage::Finalize, 0, 1);
    partial.commit()?;
    ctx.progress.report(Stage::Done, 1, 1);
    let mut report = OptimizeReport::new(Pipeline::Copc, input, output);
    report.output_bytes = copc.len() as u64;
    report.items = stats.points;
    report.nodes = stats.nodes;
    report.max_depth = stats.max_depth;
    report.warnings = warnings;
    report.details = serde_json::to_value(&stats).map_err(|e| OptimizerError::Encode(e.to_string()))?;
    report.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

// ---------------------------------------------------------------------------------------------
// COPC reader (validation, tests and `inspect`)
// ---------------------------------------------------------------------------------------------

/// One hierarchy entry.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyEntry {
    pub key: NodeKey,
    pub offset: u64,
    pub byte_size: i32,
    pub point_count: i32,
}

/// Parsed COPC file metadata.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopcInfo {
    pub point_format: u8,
    pub record_length: u16,
    pub point_count: u64,
    pub point_offset: u32,
    pub vlr_count: u32,
    pub scale: [f64; 3],
    pub offset: [f64; 3],
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub center: [f64; 3],
    pub halfsize: f64,
    pub spacing: f64,
    pub root_hier_offset: u64,
    pub root_hier_size: u64,
    pub gps_range: [f64; 2],
    pub evlr_start: u64,
    pub wkt: Option<String>,
    pub laz_items: Vec<(u16, u16, u16)>,
    pub laz_compressor: u16,
    pub laz_chunk_size: u32,
    pub entries: Vec<HierarchyEntry>,
}

/// Parses and validates a COPC file the way `copcLoader.ts` does.
pub fn read_copc(bytes: &[u8]) -> Result<CopcInfo> {
    if bytes.len() < COPC_INFO_END || &bytes[0..4] != b"LASF" || bytes[24] != 1 || bytes[25] != 4 {
        return Err(bad("not a LAS 1.4 file"));
    }
    if rd_u16(bytes, 94)? as usize != HEADER_SIZE
        || rd_text(bytes, 377, 16)? != COPC_USER
        || rd_u16(bytes, 393)? != 1
        || rd_u16(bytes, 395)? != 160
    {
        return Err(bad("missing COPC info VLR"));
    }
    let point_format = rd_u8(bytes, 104)? & 0x3F;
    let point_offset = rd_u32(bytes, 96)?;
    let vlr_count = rd_u32(bytes, 100)?;
    let other_vlrs = vlr_count.checked_sub(1).ok_or_else(|| bad("COPC file declares no VLRs"))?;
    let record_length = rd_u16(bytes, 105)?;
    let base = base_record_length(point_format).ok_or_else(|| bad(format!("COPC point format {point_format}")))?;
    if record_length < base {
        return Err(bad(format!("record length {record_length} is too short for point format {point_format}")));
    }
    let point_count = rd_u64(bytes, 247)?;
    if point_count > u32::MAX as u64 {
        return Err(bad(format!("point count {point_count} exceeds {}", u32::MAX)));
    }
    let vec3 = |at: usize| -> Result<[f64; 3]> { Ok([rd_f64(bytes, at)?, rd_f64(bytes, at + 8)?, rd_f64(bytes, at + 16)?]) };
    let vlrs = read_vlrs(bytes, COPC_INFO_END, other_vlrs, point_offset as usize)?;
    let laz = vlrs
        .iter()
        .find(|v| v.user_id == LazVlr::USER_ID && v.record_id == LazVlr::RECORD_ID)
        .ok_or_else(|| bad("missing LASzip VLR"))?;
    let laz_vlr = LazVlr::from_buffer(&laz.data)?;
    let mut info = CopcInfo {
        point_format,
        record_length,
        point_count,
        point_offset,
        vlr_count,
        scale: vec3(131)?,
        offset: vec3(155)?,
        max: [rd_f64(bytes, 179)?, rd_f64(bytes, 195)?, rd_f64(bytes, 211)?],
        min: [rd_f64(bytes, 187)?, rd_f64(bytes, 203)?, rd_f64(bytes, 219)?],
        center: vec3(429)?,
        halfsize: rd_f64(bytes, 453)?,
        spacing: rd_f64(bytes, 461)?,
        root_hier_offset: rd_u64(bytes, 469)?,
        root_hier_size: rd_u64(bytes, 477)?,
        gps_range: [rd_f64(bytes, 485)?, rd_f64(bytes, 493)?],
        evlr_start: rd_u64(bytes, 235)?,
        wkt: vlrs
            .iter()
            .find(|v| v.user_id == PROJECTION_USER && v.record_id == 2112)
            .map(|v| String::from_utf8_lossy(&v.data).trim_end_matches('\0').to_string()),
        laz_items: laz_vlr.items().iter().map(|i| (u16::from(i.item_type()), i.size(), i.version())).collect(),
        laz_compressor: rd_u16(&laz.data, 0)?,
        laz_chunk_size: laz_vlr.chunk_size(),
        entries: Vec::new(),
    };
    if !info.root_hier_size.is_multiple_of(32) || info.root_hier_offset < point_offset as u64 {
        return Err(bad("invalid hierarchy page"));
    }
    let page = slice(bytes, info.root_hier_offset as usize, info.root_hier_size as usize)?;
    for entry in page.chunks_exact(32) {
        let key = NodeKey { d: le32i(entry, 0), x: le32i(entry, 4), y: le32i(entry, 8), z: le32i(entry, 12) };
        let entry = HierarchyEntry {
            key,
            offset: u64::from_le_bytes(entry[16..24].try_into().unwrap_or_default()),
            byte_size: le32i(entry, 24),
            point_count: le32i(entry, 28),
        };
        // point_count -1 marks a child hierarchy page; anything else negative is corrupt.
        if entry.point_count < -1 || entry.byte_size < 0 {
            return Err(bad(format!("invalid hierarchy entry {:?}", entry.key)));
        }
        info.entries.push(entry);
    }
    Ok(info)
}

/// A hierarchy entry with its decompressed records.
pub type DecodedNode = (HierarchyEntry, Vec<u8>);

/// Decodes every node of a COPC file: `(entry, records)` in hierarchy order.
pub fn decode_copc(bytes: &[u8]) -> Result<(CopcInfo, Vec<DecodedNode>)> {
    let info = read_copc(bytes)?;
    let base = base_record_length(info.point_format).ok_or_else(|| bad("point format"))?;
    let extra = info.record_length.checked_sub(base).ok_or_else(|| bad("record length is too short"))?;
    let items = laz_items(info.point_format, extra)?;
    let nodes = info
        .entries
        .par_iter()
        .filter(|entry| entry.point_count > 0)
        .map(|entry| {
            let chunk = slice(bytes, entry.offset as usize, entry.byte_size as usize)?;
            Ok((*entry, decompress_chunk(&items, chunk, entry.point_count as usize)?))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((info, nodes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_are_explicit_v3_layered() {
        for (pdrf, kinds) in [(6, vec![10u16]), (7, vec![10, 11]), (8, vec![10, 12])] {
            let items = laz_items(pdrf, 3).unwrap();
            assert!(items.iter().all(|item| item.version() == 3));
            let mut expected = kinds.clone();
            expected.push(14);
            assert_eq!(items.iter().map(|i| u16::from(i.item_type())).collect::<Vec<_>>(), expected);
            let vlr = LazVlrBuilder::new(items).with_variable_chunk_size().build();
            let mut payload = Vec::new();
            vlr.write_to(&mut payload).unwrap();
            assert_eq!(u16::from_le_bytes([payload[0], payload[1]]), 3, "compressor 3 = LayeredChunked");
            assert_eq!(u32::from_le_bytes(payload[12..16].try_into().unwrap()), u32::MAX);
        }
        assert!(laz_items(9, 0).is_err());
    }

    #[test]
    fn legacy_records_are_normalized() {
        // PDRF 3: X Y Z I, bits(return 2 of 3, scan dir, edge), class 2 + withheld, angle -15, user 7, psid 9, gps, rgb
        let mut src = vec![0u8; 34];
        src[0..4].copy_from_slice(&5i32.to_le_bytes());
        src[12..14].copy_from_slice(&100u16.to_le_bytes());
        src[14] = 2 | 3 << 3 | 0x40 | 0x80;
        src[15] = 2 | 0x80;
        src[16] = (-15i8) as u8;
        src[17] = 7;
        src[18..20].copy_from_slice(&9u16.to_le_bytes());
        src[20..28].copy_from_slice(&123.5f64.to_le_bytes());
        src[28..34].copy_from_slice(&[10, 0, 20, 0, 30, 0]);
        let mut out = vec![0u8; 36];
        normalize_record(3, &src, &mut out, 34, 0);
        assert_eq!(le32i(&out, 0), 5);
        assert_eq!(out[14], 2 | 3 << 4);
        assert_eq!(out[15], 0x04 | 0xC0);
        assert_eq!(out[16], 2);
        assert_eq!(out[17], 7);
        assert_eq!(i16::from_le_bytes([out[18], out[19]]), -2500);
        assert_eq!(le16(&out, 20), 9);
        assert_eq!(le64f(&out, 22), 123.5);
        assert_eq!(&out[30..36], &[10, 0, 20, 0, 30, 0]);
    }

    #[test]
    fn inspect_rejects_underflowing_headers() {
        let mut header = vec![0u8; COPC_INFO_END];
        header[0..4].copy_from_slice(b"LASF");
        header[24] = 1;
        header[25] = 4;
        header[94..96].copy_from_slice(&(HEADER_SIZE as u16).to_le_bytes());
        header[377..381].copy_from_slice(b"copc");
        header[393..395].copy_from_slice(&1u16.to_le_bytes());
        header[395..397].copy_from_slice(&160u16.to_le_bytes());
        header[104] = 7 | 0x80;
        header[105..107].copy_from_slice(&36u16.to_le_bytes());
        // vlr_count 0 would underflow `vlr_count - 1`.
        assert!(matches!(read_copc(&header), Err(OptimizerError::InvalidInput(_))));
        header[100..104].copy_from_slice(&2u32.to_le_bytes());
        // record length shorter than PDRF 7 would underflow `record_length - base`.
        header[105..107].copy_from_slice(&10u16.to_le_bytes());
        assert!(matches!(read_copc(&header), Err(OptimizerError::InvalidInput(_))));
        header[105..107].copy_from_slice(&36u16.to_le_bytes());
        header[247..255].copy_from_slice(&(u32::MAX as u64 + 1).to_le_bytes());
        assert!(matches!(read_copc(&header), Err(OptimizerError::InvalidInput(_))));
    }

    #[test]
    fn cancelled_reads_stop_early() {
        let mut las = vec![0u8; 227];
        las[0..4].copy_from_slice(b"LASF");
        las[24] = 1;
        las[25] = 2;
        las[94..96].copy_from_slice(&227u16.to_le_bytes());
        las[96..100].copy_from_slice(&227u32.to_le_bytes());
        las[105..107].copy_from_slice(&20u16.to_le_bytes());
        las[107..111].copy_from_slice(&4u32.to_le_bytes());
        for at in [131, 139, 147] {
            las[at..at + 8].copy_from_slice(&0.01f64.to_le_bytes());
        }
        las.extend(vec![0u8; 4 * 20]);
        assert!(read_point_cloud(&las, 10).is_ok());
        let token = CancelToken::new();
        token.cancel();
        assert!(matches!(read_point_cloud_cancellable(&las, 10, &token), Err(OptimizerError::Cancelled)));
    }

    #[test]
    fn enclosing_cube_contains_extremes() {
        let cube = Cube::enclosing([1e7, -3.0, 0.1], [1e7 + 123.4567, 9.0, 0.1], [0.001; 3]);
        let (lo, hi) = cube.bounds(NodeKey::ROOT);
        assert!(lo[0] <= 1e7 && hi[0] >= 1e7 + 123.4567 && lo[1] <= -3.0 && hi[1] >= 9.0);
        assert!(cube.halfsize > 0.0);
    }
}
