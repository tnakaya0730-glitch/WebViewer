use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, Write};

use crate::atomic::ScratchDir;

use super::memory::BUCKET_WRITER_BYTES;
use super::merge::{Bounds, EMPTY_BOUNDS, extend_bounds, longest_axis};
use super::ply::{BASE_FIELDS, MAX_FIELDS, PlyFile, Record};
use super::{CANCEL_STRIDE, CancelToken, OptimizeContext, OptimizerError, Result, SplitMix, Stage, bad};

pub(super) const MAX_RECORD_BYTES: usize = MAX_FIELDS * 4 + 16;
pub(super) type Bytes = [u8; MAX_RECORD_BYTES];

#[derive(Clone, Copy)]
pub(super) struct Codec {
    fields: usize,
}

impl Codec {
    pub fn new(coefficients: usize) -> Self {
        Self { fields: BASE_FIELDS + 3 * coefficients }
    }

    pub fn pack<'a>(self, record: &Record, mass: Option<[f64; 2]>, bytes: &'a mut Bytes) -> &'a [u8] {
        let end = self.fields * 4;
        for (v, word) in record.iter().zip(bytes[..end].chunks_exact_mut(4)) {
            word.copy_from_slice(&v.to_le_bytes());
        }
        if let Some([weight, optical]) = mass {
            bytes[end..end + 8].copy_from_slice(&weight.to_le_bytes());
            bytes[end + 8..end + 16].copy_from_slice(&optical.to_le_bytes());
        }
        &bytes[..self.stride(mass.is_some())]
    }

    pub fn unpack(self, bytes: &[u8], record: &mut Record) -> [f64; 2] {
        for (v, word) in record.iter_mut().zip(bytes[..self.fields * 4].chunks_exact(4)) {
            *v = f32::from_le_bytes(word.try_into().unwrap());
        }
        let end = self.fields * 4;
        if bytes.len() > end {
            [
                f64::from_le_bytes(bytes[end..end + 8].try_into().unwrap()),
                f64::from_le_bytes(bytes[end + 8..end + 16].try_into().unwrap()),
            ]
        } else {
            [0.0; 2]
        }
    }

    pub fn stride(self, mass: bool) -> usize {
        self.fields * 4 + if mass { 16 } else { 0 }
    }
}

pub(super) fn position(bytes: &[u8]) -> [f32; 3] {
    std::array::from_fn(|axis| f32::from_le_bytes(bytes[axis * 4..axis * 4 + 4].try_into().unwrap()))
}

pub(super) fn octant(p: [f32; 3], mid: [f64; 3]) -> usize {
    usize::from(f64::from(p[0]) >= mid[0])
        | usize::from(f64::from(p[1]) >= mid[1]) << 1
        | usize::from(f64::from(p[2]) >= mid[2]) << 2
}

pub(super) fn midpoint((lo, hi): Bounds) -> [f64; 3] {
    std::array::from_fn(|axis| (lo[axis] + hi[axis]) * 0.5)
}

pub(super) struct Survey {
    count: u64,
    bounds: Bounds,
    sample: Vec<[f32; 3]>,
    rng: SplitMix,
}

impl Survey {
    const SAMPLE: usize = 65_536;

    pub fn new() -> Self {
        Self { count: 0, bounds: EMPTY_BOUNDS, sample: Vec::with_capacity(Self::SAMPLE), rng: SplitMix(0x534f_4742_5543_4b45) }
    }

    pub fn visit(&mut self, record: &Record) {
        self.count += 1;
        let p = [record[0], record[1], record[2]];
        let p64 = p.map(f64::from);
        extend_bounds(&mut self.bounds, (p64, p64));
        if self.sample.len() < Self::SAMPLE {
            self.sample.push(p);
        } else {
            let slot = self.rng.next() % self.count;
            if slot < Self::SAMPLE as u64 {
                self.sample[slot as usize] = p;
            }
        }
    }

    pub fn count(&self) -> u64 {
        self.count
    }

    pub fn quantile_bounds(mut self) -> Bounds {
        let mut bounds = self.bounds;
        let trim = self.sample.len() / 100;
        let upper = self.sample.len() - 1 - trim;
        for axis in 0..3 {
            self.sample.sort_unstable_by(|a, b| a[axis].total_cmp(&b[axis]));
            bounds.0[axis] = f64::from(self.sample[trim][axis]);
            bounds.1[axis] = f64::from(self.sample[upper][axis]);
        }
        bounds
    }
}

pub(super) struct Bucket {
    file: File,
    pub count: u64,
}

impl Bucket {
    pub fn scan(
        &mut self,
        codec: Codec,
        scratch: &ScratchDir,
        cancel: &CancelToken,
        mut visit: impl FnMut(u64, &[u8]) -> Result<()>,
    ) -> Result<()> {
        self.file.rewind().map_err(|e| scratch.error(e))?;
        let mut reader = BufReader::with_capacity(BUCKET_WRITER_BYTES, &mut self.file);
        let mut raw = [0; MAX_RECORD_BYTES];
        let bytes = &mut raw[..codec.stride(false)];
        for index in 0..self.count {
            if index % CANCEL_STRIDE as u64 == 0 {
                cancel.check()?;
            }
            reader.read_exact(bytes).map_err(|e| scratch.error(e))?;
            visit(index, bytes)?;
        }
        cancel.check()
    }

    pub fn split(mut self, codec: Codec, scratch: &ScratchDir, cancel: &CancelToken, allow_octants: bool) -> Result<Vec<Bucket>> {
        let mut bounds = EMPTY_BOUNDS;
        self.scan(codec, scratch, cancel, |_, bytes| {
            let p = position(bytes).map(f64::from);
            extend_bounds(&mut bounds, (p, p));
            Ok(())
        })?;
        let mid = midpoint(bounds);
        let mut low = 0;
        let mut high = 0;
        let axis = longest_axis(bounds);
        let mut counts = [0u64; 8];
        if allow_octants && bounds.0 != bounds.1 {
            self.scan(codec, scratch, cancel, |_, bytes| {
                counts[octant(position(bytes), mid)] += 1;
                Ok(())
            })?;
        }
        let mut writers: [Option<BucketWriter>; 8] = Default::default();
        if counts.iter().sum::<u64>() > 0 && counts.iter().all(|&count| count <= self.count / 2) {
            self.scan(codec, scratch, cancel, |_, bytes| append(&mut writers[octant(position(bytes), mid)], scratch, bytes))?;
        } else {
            // Resolve the exact median in four bounded-memory radix scans.
            // Equal keys remain in original order, including coincident points.
            let half = self.count / 2;
            if bounds.0[axis] == bounds.1[axis] {
                self.scan(codec, scratch, cancel, |i, bytes| append(&mut writers[usize::from(i >= half)], scratch, bytes))?;
            } else {
                let mut rank = half;
                let mut key = 0u32;
                let mut mask = 0u32;
                for shift in [24, 16, 8, 0] {
                    let mut bins = [0u64; 256];
                    self.scan(codec, scratch, cancel, |_, bytes| {
                        let k = float_key(position(bytes)[axis]);
                        if k & mask == key {
                            bins[((k >> shift) & 255) as usize] += 1;
                        }
                        Ok(())
                    })?;
                    let bin = bins
                        .iter()
                        .position(|&count| {
                            if rank < count {
                                true
                            } else {
                                rank -= count;
                                false
                            }
                        })
                        .expect("median rank is in the bucket");
                    key |= (bin as u32) << shift;
                    mask |= 255 << shift;
                }
                // rank now counts how many equal-key records go into the lower half.
                self.scan(codec, scratch, cancel, |_, bytes| {
                    let k = float_key(position(bytes)[axis]);
                    let lower = k < key || (k == key && low < rank);
                    if k == key {
                        low += 1;
                    }
                    high += u64::from(lower);
                    append(&mut writers[usize::from(!lower)], scratch, bytes)
                })?;
                debug_assert_eq!(high, half);
            }
        }
        drop(self);
        writers.into_iter().flatten().map(|writer| writer.finish(scratch)).collect()
    }
}

fn float_key(x: f32) -> u32 {
    let bits = if x == 0.0 { 0 } else { x.to_bits() };
    if bits >> 31 == 0 { bits ^ (1 << 31) } else { !bits }
}

struct BucketWriter {
    writer: BufWriter<File>,
    count: u64,
}

impl BucketWriter {
    fn finish(self, scratch: &ScratchDir) -> Result<Bucket> {
        let file = self.writer.into_inner().map_err(|e| scratch.error(e.into_error()))?;
        Ok(Bucket { file, count: self.count })
    }
}

fn append(slot: &mut Option<BucketWriter>, scratch: &ScratchDir, bytes: &[u8]) -> Result<()> {
    let writer = match slot {
        Some(writer) => writer,
        None => slot.insert(BucketWriter { writer: BufWriter::with_capacity(BUCKET_WRITER_BYTES, scratch.file(0)?), count: 0 }),
    };
    writer.writer.write_all(bytes).map_err(|e| scratch.error(e))?;
    writer.count += 1;
    Ok(())
}

pub(super) struct MortonBuckets {
    pub depth: usize,
    pub buckets: Vec<(usize, Bucket)>,
}

pub(super) fn partition(
    ply: &mut PlyFile,
    survey: Survey,
    cap: u64,
    scratch: &ScratchDir,
    ctx: &OptimizeContext,
) -> Result<MortonBuckets> {
    let total = survey.count();
    let depth = if total <= cap {
        0
    } else if total <= cap.saturating_mul(8) {
        1
    } else {
        2
    };
    let quantiles = survey.quantile_bounds();
    let mut slots: [Option<BucketWriter>; 64] = std::array::from_fn(|_| None);
    let mut count = 0;
    let codec = Codec::new(ply.layout.coefficients);
    let mut raw = [0; MAX_RECORD_BYTES];
    ctx.progress.report(Stage::Index, 0, total);
    ply.scan(&ctx.cancel, |record| {
        let p = [record[0], record[1], record[2]];
        let mut bounds = quantiles;
        let mut id = 0;
        for _ in 0..depth {
            let mid = midpoint(bounds);
            let o = octant(p, mid);
            id = (id << 3) | o;
            for (axis, coordinate) in mid.into_iter().enumerate() {
                if o & (1 << axis) == 0 {
                    bounds.1[axis] = coordinate;
                } else {
                    bounds.0[axis] = coordinate;
                }
            }
        }
        append(&mut slots[id], scratch, codec.pack(record, None, &mut raw))?;
        count += 1;
        if count % CANCEL_STRIDE as u64 == 0 {
            ctx.progress.report(Stage::Index, count, total);
        }
        Ok(())
    })?;
    if count != total {
        return Err(bad("PLY changed between streaming passes"));
    }
    let buckets = slots
        .into_iter()
        .enumerate()
        .filter_map(|(id, writer)| writer.map(|w| w.finish(scratch).map(|b| (id, b))))
        .collect::<Result<_>>()?;
    ctx.progress.report(Stage::Index, total, total);
    Ok(MortonBuckets { depth, buckets })
}

pub(super) fn preflight(count: u64, cap: usize) -> Result<()> {
    let estimate = count as f64 / (cap as f64 * 0.25) * 1.3;
    if estimate > super::MAX_LOD_NODES as f64 {
        return Err(OptimizerError::TooLarge(format!(
            "estimated {estimate:.0} Streamed SOG nodes exceed the v1 limit of {}; raise --min-node-splats within the runtime chunk limit or use a future v2 manifest",
            super::MAX_LOD_NODES
        )));
    }
    Ok(())
}
