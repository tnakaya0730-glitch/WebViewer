//! Sequential ADD filtering and one-bucket-at-a-time encoding.

use std::cell::RefCell;
use std::rc::Rc;

use super::*;

const TOP_NODES: usize = 9;
const BUCKETS: usize = 64;
const MAX_SPOOL_FILES: usize = TOP_NODES + BUCKETS;
const SPOOL_BUFFER: usize = 64 * 1024;
const VOXEL_POINTS: u64 = (GRID * GRID * GRID) as u64;

struct TopFilter {
    classifiers: [Classifier; TOP_NODES],
    occupied: [Vec<u64>; TOP_NODES],
    leaves: [bool; TOP_NODES],
    arrivals: [u64; TOP_NODES],
}

impl TopFilter {
    fn new(cube: Cube, leaves: [bool; TOP_NODES]) -> Self {
        Self {
            classifiers: std::array::from_fn(|i| Classifier::new(cube, top_key(i))),
            occupied: std::array::from_fn(|_| vec![0; VOXEL_WORDS]),
            leaves,
            arrivals: [0; TOP_NODES],
        }
    }

    fn route(&mut self, p: [f64; 3]) -> usize {
        let mut i = 0;
        self.arrivals[i] += 1;
        if self.leaves[i] {
            return i;
        }
        let (voxel, octant) = self.classifiers[i].classify(p);
        if occupy(&mut self.occupied[i], voxel) {
            return i;
        }
        i = 1 + octant;
        self.arrivals[i] += 1;
        if self.leaves[i] {
            return i;
        }
        let (voxel, inner) = self.classifiers[i].classify(p);
        if occupy(&mut self.occupied[i], voxel) { i } else { TOP_NODES + octant * 8 + inner }
    }
}

fn top_key(i: usize) -> NodeKey {
    if i == 0 { NodeKey::ROOT } else { NodeKey::ROOT.child(i - 1) }
}

fn spool_key(i: usize) -> NodeKey {
    if i < TOP_NODES {
        top_key(i)
    } else {
        let slot = i - TOP_NODES;
        NodeKey::ROOT.child(slot / 8).child(slot % 8)
    }
}

fn byte_len(count: u64, len: usize) -> Result<u64> {
    count.checked_mul(len as u64).ok_or_else(|| OptimizerError::TooLarge("COPC scratch size exceeds u64".into()))
}

#[derive(Default)]
struct Checksum {
    #[cfg(debug_assertions)]
    value: u64,
}

impl Checksum {
    fn add(&mut self, records: &[u8], len: usize) {
        #[cfg(debug_assertions)]
        for record in records.chunks_exact(len) {
            self.value = self.value.wrapping_add(u64::from(crc32fast::hash(record)));
        }
        #[cfg(not(debug_assertions))]
        let _ = (records, len);
    }
}

pub(super) fn encode<W: Write + Seek>(
    mut input: LasInput,
    reader: &mut (impl Read + Seek + Send + Sync),
    writer: &mut W,
    scratch: &ScratchDir,
    settings: &EncodeSettings<'_>,
) -> Result<(CopcStats, Vec<String>, u64)> {
    let ctx = settings.ctx;
    let len = input.cloud.record_length as usize;
    let count = input.cloud.count;
    let scan_total = count.saturating_mul(2);
    let channels = color_channels(input.cloud.pdrf);
    let leaf_capacity = settings.options.leaf_capacity.max(1) as u64;

    // Pass 1a. Scan the original order in bounded, normalized blocks.
    let mut points = PointStats::new();
    let mut rgb_max = 0;
    input.blocks(reader, &ctx.cancel, settings.read_error, |block, done| {
        for record in block.chunks_exact(len) {
            points.add_position(position(&input.cloud, record));
            points.add_return(record);
            rgb_max = rgb_max.max(color_max(record, channels));
        }
        ctx.progress.report(Stage::Read, done, scan_total);
        Ok(())
    })?;
    let cube = points.cube(input.cloud.scale)?;
    input.cloud.rgb_scaled = channels != 0 && rgb_max <= 255;

    // Pass 1b. Provisional internal filters see precisely the same arrivals as
    // the fast path. Discard provisional descendants of nodes found to be leaves.
    let mut leaves = [false; TOP_NODES];
    leaves[0] = count <= leaf_capacity;
    let mut state = TopFilter::new(cube, leaves);
    let mut counts = [0u64; MAX_SPOOL_FILES];
    let mut expected = Checksum::default();
    input.blocks(reader, &ctx.cancel, settings.read_error, |block, done| {
        if input.cloud.rgb_scaled {
            scale_colors(block, len, channels);
        }
        expected.add(block, len);
        for record in block.chunks_exact(len) {
            counts[state.route(position(&input.cloud, record))] += 1;
        }
        ctx.progress.report(Stage::Read, count.saturating_add(done), scan_total);
        Ok(())
    })?;
    for i in 1..TOP_NODES {
        if state.arrivals[i] <= leaf_capacity {
            leaves[i] = true;
            counts[i] = state.arrivals[i];
            let first = TOP_NODES + (i - 1) * 8;
            counts[first..first + 8].fill(0);
        }
    }
    drop(state);

    let mut files = Vec::with_capacity(MAX_SPOOL_FILES);
    for (i, &count) in counts.iter().enumerate() {
        ctx.cancel.check()?;
        if i < TOP_NODES {
            check_node_size(spool_key(i), count, len as u64)?;
        }
        let file =
            if count == 0 { None } else { Some(BufWriter::with_capacity(SPOOL_BUFFER, scratch.file(byte_len(count, len)?)?)) };
        files.push(file);
    }

    // Pass 2. Write the exact leaf and bucket sequences in input order.
    let mut state = TopFilter::new(cube, leaves);
    let mut written = [0u64; MAX_SPOOL_FILES];
    let mut actual = Checksum::default();
    input.blocks(reader, &ctx.cancel, settings.read_error, |block, done| {
        if input.cloud.rgb_scaled {
            scale_colors(block, len, channels);
        }
        actual.add(block, len);
        for record in block.chunks_exact(len) {
            let i = state.route(position(&input.cloud, record));
            let destination = files[i]
                .as_mut()
                .filter(|_| written[i] < counts[i])
                .ok_or_else(|| bad("LAS/LAZ data changed between the COPC passes"))?;
            destination.write_all(record).map_err(|error| scratch.error(error))?;
            written[i] += 1;
        }
        ctx.progress.report(Stage::Index, done, count);
        Ok(())
    })?;
    #[cfg(debug_assertions)]
    if expected.value != actual.value {
        return Err(bad("LAS/LAZ records changed between the COPC passes"));
    }
    if written != counts {
        return Err(bad("LAS/LAZ bucket counts changed between the COPC passes"));
    }
    drop(state);

    let mut buckets = BTreeMap::new();
    for (i, file) in files.into_iter().enumerate() {
        if let Some(mut file) = file {
            file.rewind().map_err(|error| scratch.error(error))?;
            let file = file.into_inner().map_err(|error| scratch.error(error.into_error()))?;
            buckets.insert(spool_key(i), Bucket { file: Rc::new(RefCell::new(file)), offset: 0, count: counts[i] });
        }
    }

    // Pass 3. Only one subtree at a time has records and point indices in memory.
    let mut chunks = ChunkWriter::new(writer, &input.cloud, ctx, settings.write_error, true, count)?;
    let processor = Processor {
        cloud: &input.cloud,
        cluster_cap: settings.plan.bucket_cap,
        len,
        cube,
        test_cap: settings.options.bucket_cap_override.is_some(),
        leaf_capacity,
        slots: settings.plan.slots,
        scratch,
        ctx,
    };
    for (key, bucket) in buckets {
        ctx.cancel.check()?;
        if key.d < 2 {
            processor.encode_file(key, bucket, &mut chunks)?;
        } else {
            processor.process(key, bucket, &mut chunks)?;
        }
    }
    let (stats, size) = chunks.finish(&input.cloud, &points, cube, settings.options)?;
    Ok((stats, input.cloud.warnings, size))
}

/// Initial buckets have their own files. A skew split uses a single backing
/// file with disjoint ranges. At most one such file stays open per ancestor,
/// keeping the combined bound below 128 even on a depth-31 path.
struct Bucket {
    file: Rc<RefCell<File>>,
    offset: u64,
    count: u64,
}

impl Bucket {
    fn scan(&self, processor: &Processor<'_>, mut visit: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
        let mut file = self.file.borrow_mut();
        file.seek(SeekFrom::Start(self.offset)).map_err(|error| processor.scratch.error(error))?;
        let mut remaining = byte_len(self.count, processor.len)?;
        let mut buffer = vec![0u8; block_records(processor.len) * processor.len];
        while remaining > 0 {
            processor.ctx.cancel.check()?;
            let size = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..size]).map_err(|error| processor.scratch.error(error))?;
            visit(&buffer[..size])?;
            remaining -= size as u64;
        }
        Ok(())
    }

    fn release(self, scratch: &ScratchDir) -> Result<()> {
        if Rc::strong_count(&self.file) > 1 {
            // Siblings are processed in ascending octant order and stored in
            // descending order, so each consumed range is at the end.
            self.file.borrow().set_len(self.offset).map_err(|error| scratch.error(error))?;
        }
        Ok(())
    }
}

struct BucketWriter {
    file: Rc<RefCell<File>>,
    offset: u64,
    end: u64,
}

impl Write for BucketWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() as u64 > self.end - self.offset {
            return Err(io::Error::other("COPC spill exceeds its planned range"));
        }
        let mut file = self.file.borrow_mut();
        file.seek(SeekFrom::Start(self.offset))?;
        let written = file.write(data)?;
        self.offset += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.borrow_mut().flush()
    }
}

struct Processor<'a> {
    cloud: &'a PointCloud,
    cluster_cap: u64,
    test_cap: bool,
    len: usize,
    cube: Cube,
    leaf_capacity: u64,
    slots: usize,
    scratch: &'a ScratchDir,
    ctx: &'a OptimizeContext,
}

impl Processor<'_> {
    fn encode_file<W: Write + Seek>(&self, key: NodeKey, bucket: Bucket, chunks: &mut ChunkWriter<'_, W>) -> Result<()> {
        let count = bucket.count;
        check_node_size(key, count, self.len as u64)?;
        let mut encoder = LayeredPointRecordCompressor::new(&mut *chunks.writer);
        encoder.set_fields_from(&chunks.layout.items)?;
        bucket.scan(self, |block| {
            for record in block.chunks_exact(self.len) {
                encoder.compress_next(record).map_err(laz_error)?;
            }
            Ok(())
        })?;
        encoder.done().map_err(laz_error)?;
        drop(encoder);
        bucket.release(self.scratch)?;
        let end = chunks.writer.stream_position().map_err(chunks.io_error)?;
        chunks.record_chunk(key, count, end - chunks.at)
    }

    fn process<W: Write + Seek>(&self, key: NodeKey, bucket: Bucket, chunks: &mut ChunkWriter<'_, W>) -> Result<()> {
        self.ctx.cancel.check()?;
        let bytes = byte_len(bucket.count, self.len)?;
        if bucket.count <= self.leaf_capacity || key.d >= MAX_DEPTH as i32 {
            return self.encode_file(key, bucket, chunks);
        }
        if bytes <= self.cluster_cap
            && let Ok(count) = u32::try_from(bucket.count)
        {
            let mut records = Vec::new();
            let size =
                usize::try_from(bytes).map_err(|_| OptimizerError::TooLarge("COPC bucket exceeds address space".into()))?;
            records.try_reserve_exact(size).map_err(|_| OptimizerError::TooLarge("COPC bucket cannot fit in memory".into()))?;
            bucket.scan(self, |block| {
                records.extend_from_slice(block);
                Ok(())
            })?;
            bucket.release(self.scratch)?;
            let builder = Builder {
                cloud: self.cloud,
                records: &records,
                cube: self.cube,
                leaf_capacity: self.leaf_capacity as usize,
                record_length: self.len as u64,
                ctx: self.ctx,
                assigned: AtomicU64::new(0),
                total: u64::from(count),
                report_index: false,
            };
            let mut nodes = builder.build(key, (0..count).collect())?;
            nodes.sort_unstable_by_key(|(key, _)| *key);
            return chunks.encode_nodes(&nodes, &records, self.len, self.slots);
        }
        let children = self.split(key, bucket, chunks)?;
        for (octant, child) in children.into_iter().enumerate() {
            if let Some(child) = child {
                self.process(key.child(octant), child, chunks)?;
            }
        }
        Ok(())
    }

    fn split<W: Write + Seek>(
        &self,
        key: NodeKey,
        bucket: Bucket,
        chunks: &mut ChunkWriter<'_, W>,
    ) -> Result<[Option<Bucket>; 8]> {
        let classifier = Classifier::new(self.cube, key);
        let mut occupied = vec![0; VOXEL_WORDS];
        let mut counts = [0u64; TOP_NODES];
        let mut min = [[i32::MAX; 3]; 8];
        let mut max = [[i32::MIN; 3]; 8];
        let mut adjacent = [[0u64; 8]; 8];
        // Count exact child ranges first. A second bounded scan writes them
        // into one preflighted file, without holding ancestor handles per child.
        bucket.scan(self, |block| {
            for record in block.chunks_exact(self.len) {
                let (voxel, octant) = classifier.classify(position(self.cloud, record));
                if occupy(&mut occupied, voxel) {
                    counts[0] += 1;
                } else {
                    counts[1 + octant] += 1;
                    let q = std::array::from_fn::<_, 3, _>(|axis| le32i(record, 4 * axis));
                    let cell = ((q[0] & 1) | (q[1] & 1) << 1 | (q[2] & 1) << 2) as usize;
                    adjacent[octant][cell] += 1;
                    for axis in 0..3 {
                        min[octant][axis] = min[octant][axis].min(q[axis]);
                        max[octant][axis] = max[octant][axis].max(q[axis]);
                    }
                }
            }
            Ok(())
        })?;
        check_node_size(key, counts[0], self.len as u64)?;
        for octant in 0..8 {
            let count = counts[1 + octant];
            // In a one-quantum box the low bits uniquely identify each
            // coordinate. A coincident group can lose at most one record per
            // remaining internal level, so avoid rejecting adjacent groups
            // that can still separate and fit at the depth limit.
            let depth_budget = u64::from(MAX_DEPTH - key.d as u32 - 1);
            let node_limit = MAX_NODE_BYTES / self.len as u64;
            let largest = adjacent[octant].into_iter().max().unwrap_or(0);
            if count >= bucket.count.saturating_sub(VOXEL_POINTS)
                && (count > self.cluster_cap / self.len as u64 || count > u32::MAX as u64)
                && (0..3).all(|axis| i64::from(max[octant][axis]) - i64::from(min[octant][axis]) <= 1)
                && (self.test_cap || largest.saturating_sub(depth_budget) > node_limit)
            {
                return Err(OptimizerError::TooLarge(format!(
                    "octree node {:?} cannot make progress splitting {count} coincident points",
                    key.child(octant)
                )));
            }
        }

        let file = Rc::new(RefCell::new(self.scratch.file(byte_len(bucket.count, self.len)?)?));
        let mut at = 0;
        let mut outputs = Vec::with_capacity(TOP_NODES);
        let mut ranges = Vec::with_capacity(TOP_NODES);
        for count in counts.into_iter().rev() {
            let end = at + byte_len(count, self.len)?;
            outputs.push(BufWriter::with_capacity(SPOOL_BUFFER, BucketWriter { file: Rc::clone(&file), offset: at, end }));
            ranges.push(Bucket { file: Rc::clone(&file), offset: at, count });
            at = end;
        }
        occupied.fill(0);
        bucket.scan(self, |block| {
            for record in block.chunks_exact(self.len) {
                let (voxel, child) = classifier.classify(position(self.cloud, record));
                let i = if occupy(&mut occupied, voxel) { 0 } else { 1 + child };
                outputs[TOP_NODES - 1 - i].write_all(record).map_err(|error| self.scratch.error(error))?;
            }
            Ok(())
        })?;
        for mut output in outputs {
            output.flush().map_err(|error| self.scratch.error(error))?;
            let range = output.get_ref();
            if range.offset != range.end {
                return Err(bad("COPC spill did not fill its planned range"));
            }
        }
        bucket.release(self.scratch)?;
        drop(occupied);
        drop(file);
        let kept = ranges.pop().ok_or_else(|| bad("missing COPC spill root"))?;
        self.encode_file(key, kept, chunks)?;
        Ok(std::array::from_fn(|_| ranges.pop().filter(|child| child.count != 0)))
    }
}
