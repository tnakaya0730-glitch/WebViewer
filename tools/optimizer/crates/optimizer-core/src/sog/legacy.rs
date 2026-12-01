//! Bounded legacy voxel-stratified selection across bucket boundaries.

use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};

use crate::atomic::ScratchDir;

use super::merge::{Bounds, EMPTY_BOUNDS, extend_bounds};
use super::spill::{Codec, MAX_RECORD_BYTES, position};
use super::{CANCEL_STRIDE, CancelToken, Result, Splats, importance, ply::MAX_FIELDS, subsample_cell, subsample_grid};

pub(super) struct LegacySamples<'a> {
    scratch: &'a ScratchDir,
    file: File,
    codec: Codec,
    count: u64,
}

struct Candidate {
    priority: f64,
    ordinal: u64,
}

impl PartialEq for Candidate {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Candidate {}

impl PartialOrd for Candidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Candidate {
    fn cmp(&self, other: &Self) -> Ordering {
        self.priority.total_cmp(&other.priority).then(other.ordinal.cmp(&self.ordinal))
    }
}

impl<'a> LegacySamples<'a> {
    pub fn new(scratch: &'a ScratchDir, codec: Codec) -> Result<Self> {
        Ok(Self { scratch, file: scratch.file(0)?, codec, count: 0 })
    }

    pub fn append(&mut self, splats: &Splats, cancel: &CancelToken) -> Result<Bounds> {
        self.file.seek(SeekFrom::End(0)).map_err(|e| self.scratch.error(e))?;
        let mut writer = BufWriter::with_capacity(128 * 1024, &mut self.file);
        let mut record = [0.0; MAX_FIELDS];
        let mut bytes = [0; MAX_RECORD_BYTES];
        let mut bounds = EMPTY_BOUNDS;
        for i in 0..splats.len() {
            if i % CANCEL_STRIDE == 0 {
                cancel.check()?;
            }
            let p = splats.position[i].map(f64::from);
            extend_bounds(&mut bounds, (p, p));
            splats.record(i, &mut record);
            writer.write_all(self.codec.pack(&record, None, &mut bytes)).map_err(|e| self.scratch.error(e))?;
        }
        writer.flush().map_err(|e| self.scratch.error(e))?;
        self.count += splats.len() as u64;
        Ok(bounds)
    }

    fn scan(&mut self, count: u64, cancel: &CancelToken, mut visit: impl FnMut(u64, &[u8])) -> Result<()> {
        let stride = self.codec.stride(false);
        self.file.seek(SeekFrom::Start((self.count - count) * stride as u64)).map_err(|e| self.scratch.error(e))?;
        let mut reader = BufReader::with_capacity(128 * 1024, &mut self.file);
        let mut bytes = [0; MAX_RECORD_BYTES];
        let raw = &mut bytes[..stride];
        for ordinal in 0..count {
            if ordinal % CANCEL_STRIDE as u64 == 0 {
                cancel.check()?;
            }
            reader.read_exact(raw).map_err(|e| self.scratch.error(e))?;
            visit(ordinal, raw);
        }
        cancel.check()
    }

    pub fn select(
        &mut self,
        bounds: Bounds,
        leaves: u64,
        target: usize,
        coefficients: usize,
        cancel: &CancelToken,
    ) -> Result<Splats> {
        let grid = subsample_grid(target);
        let mut counts = vec![0; grid.pow(3)];
        let cell = |bytes: &[u8]| subsample_cell(bounds, grid, position(bytes));
        self.scan(leaves, cancel, |_, bytes| counts[cell(bytes)] += 1)?;

        // Find the first full rank whose accumulated population reaches
        // target. Only candidates through that rank can appear in the output.
        let mut lo = 1;
        let mut hi = target;
        while lo < hi {
            let middle = lo + (hi - lo) / 2;
            if counts.iter().map(|&n| n.min(middle)).sum::<usize>() >= target {
                hi = middle;
            } else {
                lo = middle + 1;
            }
        }
        let mut cells: Vec<_> = counts
            .into_iter()
            .map(|n| {
                let limit = n.min(lo);
                (BinaryHeap::<Reverse<Candidate>>::with_capacity(limit), limit)
            })
            .collect();
        let read_f32 = |bytes: &[u8], field: usize| f32::from_le_bytes(bytes[field * 4..field * 4 + 4].try_into().unwrap());
        self.scan(leaves, cancel, |ordinal, bytes| {
            let scale = [3, 4, 5].map(|field| read_f32(bytes, field));
            let candidate = Candidate { priority: importance(scale, read_f32(bytes, 13)), ordinal };
            let (heap, limit) = &mut cells[cell(bytes)];
            if heap.len() < *limit {
                heap.push(Reverse(candidate));
            } else if let Some(mut least) = heap.peek_mut()
                && candidate > least.0
            {
                *least = Reverse(candidate);
            }
        })?;
        let mut ranked = Vec::new();
        for (heap, _) in cells {
            // Reverse makes the weakest entry come out first, and the sorted
            // heap vector then yields strongest to weakest.
            ranked.extend(heap.into_sorted_vec().into_iter().enumerate().map(|(rank, Reverse(p))| (rank, p)));
        }
        ranked.select_nth_unstable_by(target - 1, |a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
        ranked.truncate(target);
        let mut selected: Vec<_> = ranked.into_iter().map(|(_, p)| p.ordinal).collect();
        selected.sort_unstable();
        let mut selected = selected.into_iter().peekable();
        let mut out = Splats::with_capacity(coefficients, target);
        let mut record = [0.0; MAX_FIELDS];
        let codec = self.codec;
        self.scan(leaves, cancel, |ordinal, bytes| {
            if selected.peek() == Some(&ordinal) {
                selected.next();
                codec.unpack(bytes, &mut record);
                out.push_record(&record);
            }
        })?;
        Ok(out)
    }
}
