//! LAS/LAZ (LAS 1.2-1.4, PDRF 0-3 and 6-8) to COPC 1.0 (`.copc.laz`).
//!
//! Layout written (all offsets absolute):
//! * 375 B LAS 1.4 public header (legacy counts 0, `u64` count @247, PDRF | 0x80, WKT bit 4).
//! * VLR #1 COPC Info (`copc`/1, 160 B payload @429..589), VLR #2 LASzip (`laszip encoded`/22204,
//!   compressor 3, variable chunks `u32::MAX`, explicit LAZ v3 items), then optional WKT / Extra Bytes VLRs.
//! * `pointOffset`: `i64` chunk-table offset, then one independent LAZ v3 layered chunk per octree node.
//! * Variable-size LAZ chunk table, then the `copc`/1000 hierarchy EVLR (32 B entries).

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Cursor, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use laz::las::{Point6, Point7, Point8};
use laz::laszip::{ChunkTable, ChunkTableEntry};
use laz::record::{LayeredPointRecordCompressor, LayeredPointRecordDecompressor, RecordCompressor, RecordDecompressor};
use laz::{LasZipDecompressor, LazItem, LazItemRecordBuilder, LazItemType, LazVlr, LazVlrBuilder};
use rayon::prelude::*;
use serde::Serialize;

use crate::atomic::{PartialFile, ScratchDir};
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
const MIB: u64 = 1024 * 1024;
pub const DEFAULT_MEMORY_BUDGET_MB: u64 = 2048;
pub const MIN_MEMORY_BUDGET_MB: u64 = 768;
pub const HIERARCHY_PAGE_LIMIT: usize = 16_384;
const COPC_USER: &str = "copc";
const PROJECTION_USER: &str = "LASF_Projection";
const SPEC_USER: &str = "LASF_Spec";
/// Records decompressed or normalized between two cancellation checks.
const CANCEL_BLOCK: usize = 1 << 16;
const GRID: usize = VOXEL_GRID as usize;
const VOXEL_WORDS: usize = GRID * GRID * GRID / 64;

mod hierarchy;
mod out_of_core;

/// Tunables for the COPC pipeline.
#[derive(Clone, Debug)]
pub struct CopcOptions {
    /// Optional caller-specified point count ceiling.
    pub max_points: Option<u64>,
    pub memory_budget_bytes: u64,
    pub temp_dir: Option<PathBuf>,
    pub hierarchy_page_limit: Option<usize>,
    #[doc(hidden)]
    pub force_out_of_core: bool,
    #[doc(hidden)]
    pub bucket_cap_override: Option<u64>,
    /// Nodes with at most this many remaining points become leaves.
    pub leaf_capacity: usize,
}

impl Default for CopcOptions {
    fn default() -> Self {
        Self {
            max_points: None,
            memory_budget_bytes: DEFAULT_MEMORY_BUDGET_MB * MIB,
            temp_dir: None,
            hierarchy_page_limit: None,
            force_out_of_core: false,
            bucket_cap_override: None,
            leaf_capacity: 100_000,
        }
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
    decompress_records(items, Cursor::new(chunk), count)
}

fn decompress_records(items: &Vec<LazItem>, input: impl Read + Seek, count: usize) -> Result<Vec<u8>> {
    let mut decompressor = LayeredPointRecordDecompressor::new(input);
    decompressor.set_fields_from(items)?;
    let size = decompressor.record_size();
    let bytes = size.checked_mul(count).filter(|&size| size > 0).ok_or_else(|| bad("invalid LAZ chunk record count"))?;
    let mut out = vec![0u8; bytes];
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
    pub count: u64,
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

fn read_las_vlrs(
    reader: &mut (impl Read + Seek),
    range: Range<u64>,
    count: u32,
    extended: bool,
    io_error: impl Fn(io::Error) -> OptimizerError + Copy,
) -> Result<Vec<Vlr>> {
    let mut vlrs = Vec::new();
    let mut at = range.start;
    let header_len = if extended { 60 } else { 54 };
    for _ in 0..count {
        if range.end.saturating_sub(at) < header_len as u64 {
            return Err(bad(if extended { "EVLR header is truncated" } else { "VLR exceeds the point data offset" }));
        }
        reader.seek(SeekFrom::Start(at)).map_err(io_error)?;
        let mut header = [0u8; 60];
        reader.read_exact(&mut header[..header_len]).map_err(io_error)?;
        let user_id = rd_text(&header, 2, 16)?;
        let record_id = rd_u16(&header, 18)?;
        let len = if extended { rd_u64(&header, 20)? } else { u64::from(rd_u16(&header, 20)?) };
        at += header_len as u64;
        if len > range.end - at {
            return Err(bad(if extended { "EVLR data is truncated" } else { "VLR exceeds the point data offset" }));
        }
        at += len;

        // Retain the metadata used by normalization. Oversized WKT and extra bytes
        // descriptors are discarded later, so only a sentinel length is needed.
        let retained = match (user_id.as_str(), record_id) {
            (PROJECTION_USER, 2112) | (SPEC_USER, 4) => len.min(u16::MAX as u64 + 1),
            (PROJECTION_USER, 34735..=34737) => 0,
            (LazVlr::USER_ID, LazVlr::RECORD_ID) => len.min(34 + 6 * u16::MAX as u64),
            _ => continue,
        };
        let mut data = vec![0; retained as usize];
        if retained == len || user_id == LazVlr::USER_ID {
            reader.read_exact(&mut data).map_err(io_error)?;
        }
        vlrs.push(Vlr { user_id, record_id, description: String::new(), data });
    }
    Ok(vlrs)
}

type IoError<'a> = &'a dyn Fn(io::Error) -> OptimizerError;

/// Reads LAS/LAZ bytes and normalizes them to PDRF 6/7/8 records.
pub fn read_point_cloud(bytes: &[u8], max_points: u64) -> Result<PointCloud> {
    read_point_cloud_cancellable(bytes, max_points, &CancelToken::new())
}

/// Reads in cancellable blocks. This compatibility API materializes the records.
pub fn read_point_cloud_cancellable(bytes: &[u8], max_points: u64, cancel: &CancelToken) -> Result<PointCloud> {
    let io_error = |error: io::Error| bad(error.to_string());
    let mut reader = Cursor::new(bytes);
    let layout = read_las_layout(&mut reader, bytes.len() as u64, &io_error)?;
    check_point_limit(layout.cloud.count, Some(max_points))?;
    layout.read_all(&mut reader, cancel, &io_error)
}

/// Reads and normalizes a file-backed LAS or LAZ into memory.
pub fn read_point_cloud_from_file(path: &Path, max_points: u64, cancel: &CancelToken) -> Result<PointCloud> {
    let io_error = |error| OptimizerError::io(path, error);
    let (mut reader, layout) = open_las(path, &io_error)?;
    check_point_limit(layout.cloud.count, Some(max_points))?;
    layout.read_all(&mut reader, cancel, &io_error)
}

/// Reads LAS/LAZ metadata without allocating or decoding its point records.
pub fn read_las_metadata(path: &Path) -> Result<PointCloud> {
    let (_, layout) = open_las(path, &|error| OptimizerError::io(path, error))?;
    Ok(layout.cloud)
}

fn open_las(path: &Path, io_error: IoError<'_>) -> Result<(BufReader<File>, LasInput)> {
    let file = File::open(path).map_err(io_error)?;
    let size = file.metadata().map_err(io_error)?.len();
    let mut reader = BufReader::new(file);
    let layout = read_las_layout(&mut reader, size, io_error)?;
    Ok((reader, layout))
}

struct LasInput {
    cloud: PointCloud,
    point_offset: u64,
    record_length: u16,
    base_in: u16,
    laz: Option<LazVlr>,
}

impl LasInput {
    fn blocks(
        &self,
        reader: &mut (impl Read + Seek + Send + Sync),
        cancel: &CancelToken,
        io_error: IoError<'_>,
        mut visit: impl FnMut(&mut [u8], u64) -> Result<()>,
    ) -> Result<()> {
        cancel.check()?;
        reader.seek(SeekFrom::Start(self.point_offset)).map_err(io_error)?;
        if let Some(laz) = &self.laz {
            #[cfg(feature = "parallel-laz")]
            {
                // A parallel read can buffer whole compressed chunks. Only
                // opt in for modest fixed-size chunks that fit a read block.
                let chunk_size = laz.chunk_size() as usize;
                let record_len = self.record_length as usize;
                if (1..block_records(record_len)).contains(&chunk_size) && record_len <= 512 {
                    if let Ok(mut decompressor) = laz::ParLasZipDecompressor::new(&mut *reader, laz.clone()) {
                        return self.read_blocks(
                            cancel,
                            |block| decompressor.decompress_many(block).map_err(Into::into),
                            &mut visit,
                        );
                    }
                    reader.seek(SeekFrom::Start(self.point_offset)).map_err(io_error)?;
                }
            }
            let mut decompressor = LasZipDecompressor::new(reader, laz.clone())?;
            self.read_blocks(
                cancel,
                |block| decompressor.decompress_many(block).map_err(|error| OptimizerError::Laz(error.to_string())),
                &mut visit,
            )
        } else {
            self.read_blocks(cancel, |block| reader.read_exact(block).map_err(io_error), &mut visit)
        }
    }

    fn read_blocks(
        &self,
        cancel: &CancelToken,
        mut read: impl FnMut(&mut [u8]) -> Result<()>,
        mut visit: impl FnMut(&mut [u8], u64) -> Result<()>,
    ) -> Result<()> {
        let in_len = self.record_length as usize;
        let out_len = self.cloud.record_length as usize;
        // Unusually wide Extra Bytes records must fit the same fixed memory budget.
        let capacity = (block_records(in_len.max(out_len)) as u64).min(self.cloud.count) as usize;
        let mut raw = vec![0; capacity * in_len];
        let mut normalized = if self.cloud.source_format >= 6 { Vec::new() } else { vec![0; capacity * out_len] };
        let mut done = 0;
        while done < self.cloud.count {
            cancel.check()?;
            let count = (self.cloud.count - done).min(capacity as u64) as usize;
            let src = &mut raw[..count * in_len];
            read(src)?;
            let records = if self.cloud.source_format >= 6 {
                src
            } else {
                let dst = &mut normalized[..count * out_len];
                for (src, dst) in src.chunks_exact(in_len).zip(dst.chunks_exact_mut(out_len)) {
                    normalize_record(self.cloud.source_format, src, dst, self.base_in as usize, self.cloud.extra_bytes as usize);
                }
                dst
            };
            done += count as u64;
            visit(records, done)?;
        }
        cancel.check()
    }

    fn read_all(
        mut self,
        reader: &mut (impl Read + Seek + Send + Sync),
        cancel: &CancelToken,
        io_error: IoError<'_>,
    ) -> Result<PointCloud> {
        let len = usize::try_from(self.cloud.count)
            .ok()
            .and_then(|count| count.checked_mul(self.cloud.record_length as usize))
            .ok_or_else(|| OptimizerError::TooLarge("point data exceeds address space".into()))?;
        let mut records = Vec::new();
        records.try_reserve_exact(len).map_err(|_| OptimizerError::TooLarge("point records do not fit in memory".into()))?;
        self.blocks(reader, cancel, io_error, |block, _| {
            records.extend_from_slice(block);
            Ok(())
        })?;
        let len = self.cloud.record_length as usize;
        let channels = color_channels(self.cloud.pdrf);
        if channels > 0 && records.par_chunks_exact(len).map(|r| color_max(r, channels)).max().unwrap_or(0) <= 255 {
            self.cloud.rgb_scaled = true;
            records.par_chunks_mut(len * block_records(len)).try_for_each(|block| -> Result<()> {
                cancel.check()?;
                scale_colors(block, len, channels);
                Ok(())
            })?;
        }
        self.cloud.records = records;
        Ok(self.cloud)
    }
}

fn block_records(record_length: usize) -> usize {
    CANCEL_BLOCK.min(8 * MIB as usize / record_length)
}

fn color_channels(pdrf: u8) -> usize {
    match pdrf {
        7 => 3,
        8 => 4,
        _ => 0,
    }
}

fn color_max(record: &[u8], channels: usize) -> u16 {
    (0..channels).map(|i| le16(record, 30 + 2 * i)).max().unwrap_or(0)
}

fn scale_colors(block: &mut [u8], len: usize, channels: usize) {
    for record in block.chunks_exact_mut(len) {
        for i in 0..channels {
            let at = 30 + 2 * i;
            let value = le16(record, at) * 257;
            record[at..at + 2].copy_from_slice(&value.to_le_bytes());
        }
    }
}

fn read_las_layout(reader: &mut (impl Read + Seek), size: u64, io_error: IoError<'_>) -> Result<LasInput> {
    const LEGACY_HEADER_SIZE: usize = 227;
    if size < LEGACY_HEADER_SIZE as u64 {
        return Err(bad("not a LAS/LAZ file (missing LASF signature)"));
    }
    let mut header = [0; HEADER_SIZE];
    reader.read_exact(&mut header[..LEGACY_HEADER_SIZE]).map_err(io_error)?;
    if &header[0..4] != b"LASF" {
        return Err(bad("not a LAS/LAZ file (missing LASF signature)"));
    }
    let version = (rd_u8(&header, 24)?, rd_u8(&header, 25)?);
    if version.0 != 1 || !(2..=4).contains(&version.1) {
        return Err(OptimizerError::UnsupportedInput(format!("LAS version {}.{} (1.2-1.4 supported)", version.0, version.1)));
    }
    let header_size = u64::from(rd_u16(&header, 94)?);
    let point_offset = u64::from(rd_u32(&header, 96)?);
    let vlr_count = rd_u32(&header, 100)?;
    let raw_format = rd_u8(&header, 104)?;
    let compressed = raw_format & 0xC0 != 0;
    let format = raw_format & 0x3F;
    let record_length = rd_u16(&header, 105)?;
    let legacy_count = u64::from(rd_u32(&header, 107)?);
    let extended = version.1 >= 4 && header_size >= HEADER_SIZE as u64;
    let count = if extended {
        if size < HEADER_SIZE as u64 {
            return Err(bad("LAS 1.4 header is truncated"));
        }
        reader.read_exact(&mut header[LEGACY_HEADER_SIZE..]).map_err(io_error)?;
        match rd_u64(&header, 247)? {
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
    let extra_bytes = record_length - base_in;
    let scale = [rd_f64(&header, 131)?, rd_f64(&header, 139)?, rd_f64(&header, 147)?];
    let offset = [rd_f64(&header, 155)?, rd_f64(&header, 163)?, rd_f64(&header, 171)?];
    if !scale.iter().all(|s| s.is_finite() && *s > 0.0) || !offset.iter().all(|o| o.is_finite()) {
        return Err(bad("invalid scale or offset"));
    }
    if point_offset < header_size || point_offset > size {
        return Err(bad("invalid offset to point data"));
    }
    let mut vlrs = read_las_vlrs(reader, header_size..point_offset, vlr_count, false, io_error)?;
    if extended {
        let evlr_start = rd_u64(&header, 235)?;
        let evlr_count = rd_u32(&header, 243)?;
        if evlr_count > 0 && evlr_start >= point_offset {
            vlrs.extend(read_las_vlrs(reader, evlr_start..size, evlr_count, true, io_error)?);
        }
    }

    let laz = if compressed {
        let vlr = vlrs
            .iter()
            .find(|v| v.user_id == LazVlr::USER_ID && v.record_id == LazVlr::RECORD_ID)
            .ok_or_else(|| bad("compressed point format without a LASzip VLR"))?;
        let laz = LazVlr::from_buffer(&vlr.data)?;
        if laz.items_size() != record_length as u64 {
            return Err(bad("LASzip items do not match the record length"));
        }
        Some(laz)
    } else {
        if count > (size - point_offset) / u64::from(record_length) {
            return Err(bad("point data is truncated"));
        }
        None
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
    let out_length = base_record_length(pdrf)
        .and_then(|length| length.checked_add(extra_bytes))
        .ok_or_else(|| bad("normalized LAS record exceeds the LAS 1.4 record-size limit"))?;
    let mut guid = [0u8; 16];
    guid.copy_from_slice(slice(&header, 8, 16)?);
    let cloud = PointCloud {
        source_version: version,
        source_format: format,
        pdrf,
        record_length: out_length,
        extra_bytes,
        count,
        scale,
        offset,
        file_source_id: rd_u16(&header, 4)?,
        gps_standard_time: rd_u16(&header, 6)? & 1 != 0,
        guid,
        creation: (rd_u16(&header, 90)?, rd_u16(&header, 92)?),
        records: Vec::new(),
        wkt,
        extra_bytes_vlr,
        rgb_scaled: false,
        warnings,
    };
    Ok(LasInput { cloud, point_offset, record_length, base_in, laz })
}

/// Converts one record of `format` to PDRF 6/7/8 layout (extra bytes appended).
fn normalize_record(format: u8, src: &[u8], out: &mut [u8], base_in: usize, extra: usize) {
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

    fn contains(self, key: Self) -> bool {
        let depth = key.d - self.d;
        depth >= 0 && key.x >> depth == self.x && key.y >> depth == self.y && key.z >> depth == self.z
    }

    fn is_valid(self) -> bool {
        if !(0..=MAX_DEPTH as i32).contains(&self.d) {
            return false;
        }
        [self.x, self.y, self.z].iter().all(|&axis| axis >= 0 && u64::from(axis as u32) < (1 << self.d))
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

    fn enclosing(min: [f64; 3], max: [f64; 3], scale: [f64; 3]) -> Result<Cube> {
        let center = [(min[0] + max[0]) / 2.0, (min[1] + max[1]) / 2.0, (min[2] + max[2]) / 2.0];
        let extent = (0..3).map(|i| (max[i] - min[i]) / 2.0).fold(0.0f64, f64::max);
        let floor = scale.iter().copied().fold(0.0f64, f64::max);
        let mut halfsize = extent.max(floor) * (1.0 + 1e-9) + floor * 1e-3;
        while halfsize.is_finite() && center.iter().all(|value| value.is_finite()) {
            let cube = Cube { center, halfsize };
            let (lo, hi) = cube.bounds(NodeKey::ROOT);
            if (0..3).all(|i| lo[i].is_finite() && hi[i].is_finite() && lo[i] <= min[i] && max[i] <= hi[i]) {
                return Ok(cube);
            }
            halfsize *= 1.0 + 1e-6;
        }
        Err(bad("point coordinates exceed a finite COPC cube"))
    }
}

/// Octree nodes with the indices of the points they store.
type NodeList = Vec<(NodeKey, Vec<u32>)>;

fn position(cloud: &PointCloud, record: &[u8]) -> [f64; 3] {
    std::array::from_fn(|i| le32i(record, 4 * i) as f64 * cloud.scale[i] + cloud.offset[i])
}

/// Cached cube arithmetic for repeated applications of the same node classifier.
struct Classifier {
    min: [f64; 3],
    voxel: f64,
    child_min: [f64; 3],
}

impl Classifier {
    fn new(cube: Cube, key: NodeKey) -> Self {
        let (min, max) = cube.bounds(key);
        Self { min, voxel: (max[0] - min[0]) / VOXEL_GRID as f64, child_min: cube.bounds(key.child(7)).0 }
    }

    fn classify(&self, point: [f64; 3]) -> (usize, usize) {
        let cell = |axis: usize| (((point[axis] - self.min[axis]) / self.voxel).floor().max(0.0) as usize).min(GRID - 1);
        let voxel = cell(0) + GRID * (cell(1) + GRID * cell(2));
        let octant = usize::from(point[0] >= self.child_min[0])
            | usize::from(point[1] >= self.child_min[1]) << 1
            | usize::from(point[2] >= self.child_min[2]) << 2;
        (voxel, octant)
    }
}

fn occupy(occupied: &mut [u64], id: usize) -> bool {
    let (word, bit) = (&mut occupied[id / 64], 1u64 << (id % 64));
    let vacant = *word & bit == 0;
    *word |= bit;
    vacant
}

struct Builder<'a> {
    cloud: &'a PointCloud,
    records: &'a [u8],
    cube: Cube,
    leaf_capacity: usize,
    record_length: u64,
    ctx: &'a OptimizeContext,
    assigned: AtomicU64,
    total: u64,
    report_index: bool,
}

impl Builder<'_> {
    fn build(&self, key: NodeKey, points: Vec<u32>) -> Result<NodeList> {
        self.ctx.cancel.check()?;
        let depth = key.d as u32;
        if points.len() <= self.leaf_capacity || depth >= MAX_DEPTH {
            return self.finish(key, points);
        }
        let classifier = Classifier::new(self.cube, key);
        let mut occupied = vec![0u64; VOXEL_WORDS];
        let mut kept = Vec::new();
        let mut children: [Vec<u32>; 8] = Default::default();
        for (i, &index) in points.iter().enumerate() {
            if i % CANCEL_BLOCK == 0 {
                self.ctx.cancel.check()?;
            }
            let at = index as usize * self.record_length as usize;
            let (id, octant) = classifier.classify(position(self.cloud, &self.records[at..]));
            if occupy(&mut occupied, id) {
                kept.push(index);
            } else {
                children[octant].push(index);
            }
        }
        drop(occupied);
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
        check_node_size(key, points.len() as u64, self.record_length)?;
        if self.report_index {
            let done = self.assigned.fetch_add(points.len() as u64, Ordering::Relaxed) + points.len() as u64;
            self.ctx.progress.report(Stage::Index, done, self.total);
        }
        Ok(vec![(key, points)])
    }
}

fn check_node_size(key: NodeKey, points: u64, len: u64) -> Result<()> {
    if points > MAX_NODE_BYTES / len || points > i32::MAX as u64 {
        return Err(OptimizerError::TooLarge(format!(
            "octree node {key:?} holds {points} points and exceeds the 256 MiB or signed 32-bit node limit"
        )));
    }
    Ok(())
}

/// Built octree: per-node point indices in key order.
pub struct Octree {
    pub cube: Cube,
    pub spacing: f64,
    pub nodes: BTreeMap<NodeKey, Vec<u32>>,
}

/// Builds the ADD octree: every point is stored in exactly one node.
pub fn build_octree(cloud: &PointCloud, options: &CopcOptions, ctx: &OptimizeContext) -> Result<(Octree, [f64; 3], [f64; 3])> {
    let count =
        u32::try_from(cloud.count).map_err(|_| OptimizerError::TooLarge("in-memory octree exceeds u32 indices".into()))?;
    let len = cloud.record_length as usize;
    let (min, max) = cloud
        .records
        .par_chunks(len)
        .map(|record| position(cloud, record))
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
    let cube = Cube::enclosing(min, max, cloud.scale)?;
    let builder = Builder {
        cloud,
        records: &cloud.records,
        cube,
        leaf_capacity: options.leaf_capacity.max(1),
        record_length: len as u64,
        ctx,
        assigned: AtomicU64::new(0),
        total: cloud.count,
        report_index: true,
    };
    let nodes = builder.build(NodeKey::ROOT, (0..count).collect())?;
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
    pub mode: &'static str,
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

/// Converts LAS/LAZ bytes into COPC bytes. File callers should use [`convert`].
pub fn copc_from_bytes(bytes: &[u8], options: &CopcOptions, ctx: &OptimizeContext) -> Result<(Vec<u8>, CopcStats, Vec<String>)> {
    let io_error = |error: io::Error| bad(error.to_string());
    let mut reader = Cursor::new(bytes);
    let mut writer = Cursor::new(Vec::new());
    ctx.progress.report(Stage::Read, 0, 1);
    let input = read_las_layout(&mut reader, bytes.len() as u64, &io_error)?;
    let temp = std::env::temp_dir();
    let (stats, warnings, _) = encode_input(input, &mut reader, &mut writer, &temp.join("copc"), options, ctx, [&io_error; 2])?;
    Ok((writer.into_inner(), stats, warnings))
}

const FIXED_OVERHEAD: u64 = 96 * MIB;
const SMALL_NODE_BYTES: u64 = 75 * MIB;
const TYPICAL_ENCODE_SCRATCH: u64 = 192 * MIB;
const MAX_NODE_COMPRESS_SCRATCH: u64 = 384 * MIB;

struct MemoryPlan {
    fast: bool,
    slots: usize,
    bucket_cap: u64,
}

impl MemoryPlan {
    fn new(input: &LasInput, options: &CopcOptions) -> Result<Self> {
        let budget = options.memory_budget_bytes;
        if budget < MIN_MEMORY_BUDGET_MB * MIB {
            return Err(bad(format!("COPC memory budget must be at least {MIN_MEMORY_BUDGET_MB} MiB")));
        }
        let threads = rayon::current_num_threads().max(1) as u64;
        let output_len = u64::from(input.cloud.record_length);
        let input_len = if input.cloud.source_format >= 6 { 0 } else { u64::from(input.record_length) };
        let count = input.cloud.count;
        let voxel_bytes = threads * (VOXEL_WORDS as u64 * 8);
        let encoder = (threads * MAX_NODE_COMPRESS_SCRATCH).min(count.saturating_mul(output_len * 3));
        let fast_peak = count
            .saturating_mul(input_len + output_len + 24)
            .saturating_add(encoder)
            .saturating_add(FIXED_OVERHEAD + voxel_bytes);
        let encode_budget = (budget / 3).min(budget.saturating_sub(FIXED_OVERHEAD + MAX_NODE_BYTES + voxel_bytes));
        let slots = (encode_budget / TYPICAL_ENCODE_SCRATCH).clamp(1, threads);
        let encode_scratch = (slots * TYPICAL_ENCODE_SCRATCH).max(MAX_NODE_COMPRESS_SCRATCH);
        let available = budget.saturating_sub(FIXED_OVERHEAD + encode_scratch + voxel_bytes);
        let bucket_cap =
            ((u128::from(available) * u128::from(output_len) / u128::from(output_len + 8)) as u64).max(MAX_NODE_BYTES);
        Ok(Self {
            fast: count <= u32::MAX as u64
                && fast_peak <= budget
                && !options.force_out_of_core
                && options.bucket_cap_override.is_none(),
            slots: slots as usize,
            bucket_cap: options.bucket_cap_override.unwrap_or(bucket_cap),
        })
    }
}

fn check_point_limit(count: u64, ceiling: Option<u64>) -> Result<()> {
    if let Some(limit) = ceiling
        && count > limit
    {
        return Err(OptimizerError::TooLarge(format!("{count} points exceed the --max-points limit of {limit}")));
    }
    Ok(())
}

struct PointStats {
    min: [f64; 3],
    max: [f64; 3],
    gps_min: f64,
    gps_max: f64,
    by_return: [u64; 15],
}

impl PointStats {
    fn new() -> Self {
        Self {
            min: [f64::INFINITY; 3],
            max: [f64::NEG_INFINITY; 3],
            gps_min: f64::INFINITY,
            gps_max: f64::NEG_INFINITY,
            by_return: [0; 15],
        }
    }

    fn add_return(&mut self, record: &[u8]) {
        let gps = le64f(record, 22);
        self.gps_min = self.gps_min.min(gps);
        self.gps_max = self.gps_max.max(gps);
        if let Some(count) = self.by_return.get_mut((record[14] & 15).wrapping_sub(1) as usize) {
            *count += 1;
        }
    }

    fn add_position(&mut self, p: [f64; 3]) {
        for (axis, value) in p.into_iter().enumerate() {
            self.min[axis] = self.min[axis].min(value);
            self.max[axis] = self.max[axis].max(value);
        }
    }

    fn cube(&self, scale: [f64; 3]) -> Result<Cube> {
        if !self.min.iter().chain(&self.max).all(|v| v.is_finite()) {
            return Err(bad("non-finite point coordinates"));
        }
        Cube::enclosing(self.min, self.max, scale)
    }
}

struct OutputLayout {
    items: Vec<LazItem>,
    laz_vlr: LazVlr,
    vlrs: Vec<u8>,
    vlr_count: u32,
    point_offset: u64,
}

impl OutputLayout {
    fn new(cloud: &PointCloud) -> Result<Self> {
        let items = laz_items(cloud.pdrf, cloud.extra_bytes)?;
        let laz_vlr = LazVlrBuilder::new(items.clone()).with_variable_chunk_size().build();
        let mut laz_payload = Vec::new();
        laz_vlr.write_to(&mut laz_payload).map_err(laz_error)?;
        let mut vlrs = Vec::new();
        vlr_header(&mut vlrs, LazVlr::USER_ID, LazVlr::RECORD_ID, laz_payload.len() as u16, "https://laszip.org");
        vlrs.extend(laz_payload);
        let mut vlr_count = 2;
        if let Some(wkt) = &cloud.wkt {
            vlr_header(&mut vlrs, PROJECTION_USER, 2112, wkt.len() as u16, "OGC WKT");
            vlrs.extend_from_slice(wkt);
            vlr_count += 1;
        }
        if let Some(eb) = &cloud.extra_bytes_vlr {
            vlr_header(&mut vlrs, SPEC_USER, 4, eb.len() as u16, "Extra Bytes");
            vlrs.extend_from_slice(eb);
            vlr_count += 1;
        }
        let point_offset = (COPC_INFO_END + vlrs.len()) as u64;
        Ok(Self { items, laz_vlr, vlrs, vlr_count, point_offset })
    }

    fn header(&self, cloud: &PointCloud, points: &PointStats, cube: Cube, footer: Footer) -> Vec<u8> {
        let mut out = Vec::with_capacity(COPC_INFO_END);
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
        out.extend_from_slice(&(self.point_offset as u32).to_le_bytes());
        out.extend_from_slice(&self.vlr_count.to_le_bytes());
        out.push(cloud.pdrf | 0x80);
        out.extend_from_slice(&cloud.record_length.to_le_bytes());
        out.extend_from_slice(&[0u8; 4 + 20]);
        for value in cloud.scale.iter().chain(&cloud.offset) {
            out.extend_from_slice(&value.to_le_bytes());
        }
        for axis in 0..3 {
            out.extend_from_slice(&points.max[axis].to_le_bytes());
            out.extend_from_slice(&points.min[axis].to_le_bytes());
        }
        out.extend_from_slice(&0u64.to_le_bytes());
        out.extend_from_slice(&footer.evlr_start.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&cloud.count.to_le_bytes());
        for value in points.by_return {
            out.extend_from_slice(&value.to_le_bytes());
        }
        debug_assert_eq!(out.len(), HEADER_SIZE);
        vlr_header(&mut out, COPC_USER, 1, 160, "COPC info");
        for value in cube.center {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&cube.halfsize.to_le_bytes());
        out.extend_from_slice(&(2.0 * cube.halfsize / VOXEL_GRID as f64).to_le_bytes());
        out.extend_from_slice(&(footer.evlr_start + 60).to_le_bytes());
        out.extend_from_slice(&footer.root_hier_size.to_le_bytes());
        let gps = if points.gps_min.is_finite() { [points.gps_min, points.gps_max] } else { [0.0; 2] };
        for value in gps {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&[0u8; 88]);
        debug_assert_eq!(out.len(), COPC_INFO_END);
        out
    }
}

struct Footer {
    evlr_start: u64,
    root_hier_size: u64,
}

struct ChunkWriter<'a, W> {
    writer: &'a mut W,
    layout: OutputLayout,
    table: ChunkTable,
    entries: Vec<HierarchyEntry>,
    at: u64,
    ctx: &'a OptimizeContext,
    io_error: IoError<'a>,
    report_points: bool,
    done: u64,
    total: u64,
}

fn laz_error(error: io::Error) -> OptimizerError {
    OptimizerError::Laz(error.to_string())
}

impl<'a, W: Write + Seek> ChunkWriter<'a, W> {
    fn new(
        writer: &'a mut W,
        cloud: &PointCloud,
        ctx: &'a OptimizeContext,
        io_error: IoError<'a>,
        report_points: bool,
        total: u64,
    ) -> Result<Self> {
        let layout = OutputLayout::new(cloud)?;
        writer.write_all(&[0; COPC_INFO_END]).map_err(io_error)?;
        writer.write_all(&layout.vlrs).map_err(io_error)?;
        writer.write_all(&[0; 8]).map_err(io_error)?;
        let at = layout.point_offset + 8;
        Ok(Self {
            writer,
            layout,
            table: ChunkTable::default(),
            entries: Vec::new(),
            at,
            ctx,
            io_error,
            report_points,
            done: 0,
            total,
        })
    }

    fn record_chunk(&mut self, key: NodeKey, count: u64, bytes: u64) -> Result<()> {
        let byte_size =
            i32::try_from(bytes).map_err(|_| OptimizerError::TooLarge(format!("{key:?} compressed chunk exceeds i32")))?;
        let point_count =
            i32::try_from(count).map_err(|_| OptimizerError::TooLarge(format!("{key:?} point count exceeds i32")))?;
        self.entries.push(HierarchyEntry { key, offset: self.at, byte_size, point_count });
        self.table.push(ChunkTableEntry { point_count: count, byte_count: bytes });
        self.at += bytes;
        self.done += if self.report_points { count } else { 1 };
        self.ctx.progress.report(Stage::Encode, self.done, self.total);
        Ok(())
    }

    fn encode_nodes(&mut self, nodes: &NodeList, records: &[u8], len: usize, slots: usize) -> Result<()> {
        let mut first = 0;
        while first < nodes.len() {
            self.ctx.cancel.check()?;
            let batch: Vec<_> = nodes[first..]
                .iter()
                .take(slots)
                .take_while(|(_, indices)| indices.len() as u64 * len as u64 <= SMALL_NODE_BYTES)
                .collect();
            if batch.is_empty() {
                let (key, indices) = &nodes[first];
                let mut encoder = LayeredPointRecordCompressor::new(&mut *self.writer);
                encoder.set_fields_from(&self.layout.items)?;
                encode_indexed(&mut encoder, records, indices, len, &self.ctx.cancel)?;
                drop(encoder);
                let end = self.writer.stream_position().map_err(self.io_error)?;
                self.record_chunk(*key, indices.len() as u64, end - self.at)?;
                first += 1;
                continue;
            }

            // Only the current batch can publish. Its channel and reorder buffer
            // hold at most one compressed chunk per reserved slot.
            let (send, receive) = std::sync::mpsc::sync_channel(batch.len());
            let items = &self.layout.items;
            let cancel = &self.ctx.cancel;
            batch.par_iter().enumerate().for_each_with(send, |send, (i, (_, indices))| {
                let data: Result<Vec<u8>> = (|| {
                    let mut encoder = LayeredPointRecordCompressor::new(Vec::new());
                    encoder.set_fields_from(items)?;
                    encode_indexed(&mut encoder, records, indices, len, cancel)?;
                    Ok(encoder.into_inner())
                })();
                let _ = send.send((i, data));
            });
            let mut reorder: Vec<_> = receive.into_iter().collect();
            reorder.sort_unstable_by_key(|(index, _)| *index);
            for (index, data) in reorder {
                self.ctx.cancel.check()?;
                let data = data?;
                let (key, indices) = batch[index];
                self.writer.write_all(&data).map_err(self.io_error)?;
                self.record_chunk(*key, indices.len() as u64, data.len() as u64)?;
            }
            first += batch.len();
        }
        Ok(())
    }

    fn finish(mut self, cloud: &PointCloud, points: &PointStats, cube: Cube, options: &CopcOptions) -> Result<(CopcStats, u64)> {
        self.ctx.cancel.check()?;
        self.ctx.progress.report(Stage::Write, 0, 1);
        let chunk_table_offset =
            i64::try_from(self.at).map_err(|_| OptimizerError::TooLarge("LAZ chunk-table offset exceeds i64".into()))?;
        if self.entries.len() > u32::MAX as usize {
            return Err(OptimizerError::TooLarge("LAZ chunk table exceeds u32 entries".into()));
        }
        self.table.write_to(&mut *self.writer, &self.layout.laz_vlr).map_err(self.io_error)?;
        drop(self.table);
        let evlr_start = self.writer.stream_position().map_err(self.io_error)?;
        let page_limit = options.hierarchy_page_limit.unwrap_or(HIERARCHY_PAGE_LIMIT);
        self.entries.sort_unstable_by_key(|entry| entry.key);
        let (root_hier_size, total_bytes) =
            hierarchy::write(self.writer, &self.entries, evlr_start, page_limit, self.ctx, self.io_error)?;
        let header = self.layout.header(cloud, points, cube, Footer { evlr_start, root_hier_size });
        self.writer.rewind().map_err(self.io_error)?;
        self.writer.write_all(&header).map_err(self.io_error)?;
        self.writer.seek(SeekFrom::Start(self.layout.point_offset)).map_err(self.io_error)?;
        self.writer.write_all(&chunk_table_offset.to_le_bytes()).map_err(self.io_error)?;
        self.writer.flush().map_err(self.io_error)?;
        self.ctx.progress.report(Stage::Write, 1, 1);
        let stats = CopcStats {
            mode: if self.report_points { "out-of-core" } else { "in-memory" },
            points: cloud.count,
            nodes: self.entries.len() as u64,
            max_depth: self.entries.last().map_or(0, |entry| entry.key.d as u32),
            point_format: cloud.pdrf,
            record_length: cloud.record_length,
            source_format: cloud.source_format,
            source_version: format!("{}.{}", cloud.source_version.0, cloud.source_version.1),
            center: cube.center,
            halfsize: cube.halfsize,
            spacing: 2.0 * cube.halfsize / VOXEL_GRID as f64,
            rgb_scaled_8_to_16: cloud.rgb_scaled,
            has_wkt: cloud.wkt.is_some(),
        };
        Ok((stats, evlr_start + 60 + total_bytes))
    }
}

fn encode_indexed<W>(
    encoder: &mut impl RecordCompressor<W>,
    records: &[u8],
    indices: &[u32],
    len: usize,
    cancel: &CancelToken,
) -> Result<()> {
    for group in indices.chunks(CANCEL_BLOCK) {
        cancel.check()?;
        for &index in group {
            let at = index as usize * len;
            encoder.compress_next(&records[at..at + len]).map_err(laz_error)?;
        }
    }
    encoder.done().map_err(laz_error)
}

struct EncodeSettings<'a> {
    options: &'a CopcOptions,
    plan: &'a MemoryPlan,
    ctx: &'a OptimizeContext,
    read_error: IoError<'a>,
    write_error: IoError<'a>,
}

fn encode_input(
    input: LasInput,
    reader: &mut (impl Read + Seek + Send + Sync),
    writer: &mut (impl Write + Seek),
    output: &Path,
    options: &CopcOptions,
    ctx: &OptimizeContext,
    [read_error, write_error]: [IoError<'_>; 2],
) -> Result<(CopcStats, Vec<String>, u64)> {
    check_point_limit(input.cloud.count, options.max_points)?;
    if let Some(limit) = options.hierarchy_page_limit
        && !(8..=i32::MAX as usize / 32).contains(&limit)
    {
        return Err(bad("COPC hierarchy page limit must be between 8 and i32::MAX / 32 entries"));
    }
    let plan = MemoryPlan::new(&input, options)?;
    if !plan.fast {
        let scratch = ScratchDir::new(output, options.temp_dir.as_deref())?;
        let settings = EncodeSettings { options, plan: &plan, ctx, read_error, write_error };
        return out_of_core::encode(input, reader, writer, &scratch, &settings);
    }
    let cloud = input.read_all(reader, &ctx.cancel, read_error)?;
    ctx.progress.report(Stage::Normalize, 1, 1);
    let (tree, min, max) = build_octree(&cloud, options, ctx)?;
    let len = cloud.record_length as usize;
    let mut points = PointStats { min, max, ..PointStats::new() };
    for block in cloud.records.chunks(len * CANCEL_BLOCK) {
        ctx.cancel.check()?;
        for record in block.chunks_exact(len) {
            points.add_return(record);
        }
    }
    let mut chunks = ChunkWriter::new(writer, &cloud, ctx, write_error, false, tree.nodes.len() as u64)?;
    chunks.encode_nodes(&tree.nodes.into_iter().collect(), &cloud.records, len, plan.slots)?;
    let (stats, size) = chunks.finish(&cloud, &points, tree.cube, options)?;
    Ok((stats, cloud.warnings, size))
}

/// Converts `input` (LAS/LAZ) into `output` (`.copc.laz`) atomically.
pub fn convert(input: &Path, output: &Path, options: &CopcOptions, ctx: &OptimizeContext) -> Result<OptimizeReport> {
    let started = Instant::now();
    crate::atomic::check_overlap(input, output, options.temp_dir.as_deref())?;
    let partial = PartialFile::new(output, ctx.force)?;
    ctx.progress.report(Stage::Read, 0, 1);
    let read_error = |error| OptimizerError::io(input, error);
    let write_error = |error| OptimizerError::io(partial.path(), error);
    let (mut reader, layout) = open_las(input, &read_error)?;
    let mut writer = partial.create()?;
    let (stats, warnings, size) =
        encode_input(layout, &mut reader, &mut writer, output, options, ctx, [&read_error, &write_error])?;
    drop(reader);
    ctx.cancel.check()?;
    writer.get_ref().sync_data().map_err(write_error)?;
    drop(writer);
    ctx.progress.report(Stage::Finalize, 0, 1);
    ctx.cancel.check()?;
    partial.commit()?;
    ctx.progress.report(Stage::Done, 1, 1);
    let mut report = OptimizeReport::new(Pipeline::Copc, input, output);
    report.output_bytes = size;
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
    read_copc_metadata(&mut Cursor::new(bytes), bytes.len() as u64, &|error| bad(error.to_string()))
}

/// Reads COPC headers and hierarchy pages from a file without reading point chunks.
pub fn read_copc_from_file(path: &Path) -> Result<CopcInfo> {
    let io_error = |error| OptimizerError::io(path, error);
    let file = File::open(path).map_err(io_error)?;
    let size = file.metadata().map_err(io_error)?.len();
    read_copc_metadata(&mut BufReader::new(file), size, &io_error)
}

fn read_copc_metadata(reader: &mut (impl Read + Seek), size: u64, io_error: IoError<'_>) -> Result<CopcInfo> {
    if size < COPC_INFO_END as u64 {
        return Err(bad("truncated COPC header"));
    }
    let mut header = [0u8; COPC_INFO_END];
    reader.read_exact(&mut header).map_err(io_error)?;
    let bytes = &header;
    if &bytes[0..4] != b"LASF" || bytes[24] != 1 || bytes[25] != 4 {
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
    let point_end = u64::from(point_offset);
    if point_end < COPC_INFO_END as u64 || point_end > size {
        return Err(bad("invalid COPC point offset"));
    }
    let point_count = rd_u64(bytes, 247)?;
    let vec3 = |at: usize| -> Result<[f64; 3]> { Ok([rd_f64(bytes, at)?, rd_f64(bytes, at + 8)?, rd_f64(bytes, at + 16)?]) };
    let vlrs = read_las_vlrs(reader, COPC_INFO_END as u64..point_end, other_vlrs, false, io_error)?;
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
    hierarchy::read(reader, size, rd_u32(bytes, 243)?, &mut info, io_error)?;
    Ok(info)
}

/// A hierarchy entry with its decompressed records.
pub type DecodedNode = (HierarchyEntry, Vec<u8>);

/// Decodes every node of a COPC file: `(entry, records)` in hierarchy order.
pub fn decode_copc(bytes: &[u8]) -> Result<(CopcInfo, Vec<DecodedNode>)> {
    let info = read_copc(bytes)?;
    let items = decoder_items(&info)?;
    let nodes = info
        .entries
        .par_iter()
        .filter(|entry| entry.point_count > 0)
        .map(|entry| {
            let offset = usize::try_from(entry.offset).map_err(|_| bad("COPC chunk exceeds address space"))?;
            let chunk = slice(bytes, offset, entry.byte_size as usize)?;
            Ok((*entry, decompress_chunk(&items, chunk, checked_node_count(&info, entry)?)?))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((info, nodes))
}

/// Visits each decoded node using file ranges. Only one chunk's records are
/// materialized at a time, regardless of the total file size or point count.
pub fn decode_copc_from_file(path: &Path, mut visit: impl FnMut(HierarchyEntry, &[u8]) -> Result<()>) -> Result<CopcInfo> {
    let io_error = |error| OptimizerError::io(path, error);
    let file = File::open(path).map_err(io_error)?;
    let size = file.metadata().map_err(io_error)?.len();
    let mut reader = BufReader::new(file);
    let info = read_copc_metadata(&mut reader, size, &io_error)?;
    let items = decoder_items(&info)?;
    for entry in info.entries.iter().filter(|entry| entry.point_count > 0) {
        let count = checked_node_count(&info, entry)?;
        let chunk = ChunkRange::new(&mut reader, entry.offset, entry.byte_size as u64).map_err(io_error)?;
        let records = decompress_records(&items, chunk, count)?;
        visit(*entry, &records)?;
    }
    Ok(info)
}

struct ChunkRange<'a, R> {
    reader: &'a mut R,
    start: u64,
    size: u64,
    position: u64,
}

impl<'a, R: Seek> ChunkRange<'a, R> {
    fn new(reader: &'a mut R, start: u64, size: u64) -> io::Result<Self> {
        reader.seek(SeekFrom::Start(start))?;
        Ok(Self { reader, start, size, position: 0 })
    }
}

impl<R: Read> Read for ChunkRange<'_, R> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let len = (bytes.len() as u64).min(self.size - self.position) as usize;
        let read = self.reader.read(&mut bytes[..len])?;
        self.position += read as u64;
        Ok(read)
    }
}

impl<R: Seek> Seek for ChunkRange<'_, R> {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let position = match from {
            SeekFrom::Start(position) => Some(position),
            SeekFrom::Current(delta) => self.position.checked_add_signed(delta),
            SeekFrom::End(delta) => self.size.checked_add_signed(delta),
        };
        let position = position
            .filter(|&position| position <= self.size)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "seek outside COPC chunk"))?;
        self.reader.seek(SeekFrom::Start(self.start + position))?;
        self.position = position;
        Ok(position)
    }
}

fn decoder_items(info: &CopcInfo) -> Result<Vec<LazItem>> {
    let base = base_record_length(info.point_format).ok_or_else(|| bad("point format"))?;
    let extra = info.record_length.checked_sub(base).ok_or_else(|| bad("record length is too short"))?;
    laz_items(info.point_format, extra)
}

fn checked_node_count(info: &CopcInfo, entry: &HierarchyEntry) -> Result<usize> {
    check_node_size(entry.key, entry.point_count as u64, u64::from(info.record_length))?;
    Ok(entry.point_count as usize)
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
    fn file_conversion_matches_bytes_for_las_and_laz() {
        use crate::atomic::PartialDir;
        use laz::LasZipCompressor;

        let target = std::env::temp_dir().join(format!("webviewer-opt-copc-{}", std::process::id()));
        let dir = PartialDir::new(&target, false).unwrap();
        let ctx = OptimizeContext::new(Pipeline::Copc);
        let options = CopcOptions { max_points: Some(200_000_001), leaf_capacity: 10_000, ..Default::default() };
        let count = CANCEL_BLOCK as u64 + 24;
        let mut records = Vec::new();
        for i in 0..count as i32 {
            let mut record = [0u8; 36];
            record[..4].copy_from_slice(&(i * 13).to_le_bytes());
            record[4..8].copy_from_slice(&(-i).to_le_bytes());
            record[14] = 0x11;
            record[22..30].copy_from_slice(&(i as f64).to_le_bytes());
            record[30..32].copy_from_slice(&(i as u16).to_le_bytes());
            records.extend_from_slice(&record);
        }
        for (suffix, compressed) in [("las", false), ("laz", true)] {
            let mut input_bytes = vec![0u8; HEADER_SIZE];
            input_bytes[..4].copy_from_slice(b"LASF");
            input_bytes[24..26].copy_from_slice(&[1, 4]);
            input_bytes[94..96].copy_from_slice(&(HEADER_SIZE as u16).to_le_bytes());
            input_bytes[104] = if compressed { 7 | 0x80 } else { 7 };
            input_bytes[105..107].copy_from_slice(&36u16.to_le_bytes());
            input_bytes[247..255].copy_from_slice(&count.to_le_bytes());
            for at in [131, 139, 147] {
                input_bytes[at..at + 8].copy_from_slice(&0.001f64.to_le_bytes());
            }
            let laz_vlr = LazVlrBuilder::new(laz_items(7, 0).unwrap()).with_fixed_chunk_size(997).build();
            if compressed {
                let mut vlr_bytes = Vec::new();
                laz_vlr.write_to(&mut vlr_bytes).unwrap();
                vlr_header(&mut input_bytes, LazVlr::USER_ID, LazVlr::RECORD_ID, vlr_bytes.len() as u16, "LASzip");
                input_bytes.extend(vlr_bytes);
                input_bytes[100..104].copy_from_slice(&1u32.to_le_bytes());
            }
            let point_offset = input_bytes.len() as u32;
            input_bytes[96..100].copy_from_slice(&point_offset.to_le_bytes());
            if compressed {
                let mut cursor = Cursor::new(input_bytes);
                cursor.set_position(u64::from(point_offset));
                let mut compressor = LasZipCompressor::new(cursor, laz_vlr).unwrap();
                compressor.compress_many(&records).unwrap();
                compressor.done().unwrap();
                input_bytes = compressor.into_inner().into_inner();
            } else {
                input_bytes.extend_from_slice(&records);
            }
            let wkt = b"LOCAL_CS[\"Test\"]";
            let evlr_offset = input_bytes.len() as u64;
            input_bytes[235..243].copy_from_slice(&evlr_offset.to_le_bytes());
            input_bytes[243..247].copy_from_slice(&1u32.to_le_bytes());
            input_bytes.extend_from_slice(&0u16.to_le_bytes());
            put_text(&mut input_bytes, PROJECTION_USER, 16);
            input_bytes.extend_from_slice(&2112u16.to_le_bytes());
            input_bytes.extend_from_slice(&(wkt.len() as u64).to_le_bytes());
            put_text(&mut input_bytes, "WKT", 32);
            input_bytes.extend_from_slice(wkt);

            let input = dir.path().join(format!("input.{suffix}"));
            let output = dir.path().join(format!("{suffix}.copc.laz"));
            std::fs::write(&input, &input_bytes).unwrap();
            let (expected, stats, _) = copc_from_bytes(&input_bytes, &options, &ctx).unwrap();
            assert!(stats.has_wkt);
            let report = convert(&input, &output, &options, &ctx).unwrap();
            assert_eq!(report.output_bytes, expected.len() as u64);
            assert_eq!(std::fs::read(output).unwrap(), expected, "{suffix}");
        }
    }

    #[test]
    fn enclosing_cube_contains_extremes() {
        let cube = Cube::enclosing([1e7, -3.0, 0.1], [1e7 + 123.4567, 9.0, 0.1], [0.001; 3]).unwrap();
        let (lo, hi) = cube.bounds(NodeKey::ROOT);
        assert!(lo[0] <= 1e7 && hi[0] >= 1e7 + 123.4567 && lo[1] <= -3.0 && hi[1] >= 9.0);
        assert!(cube.halfsize > 0.0);
    }
}
