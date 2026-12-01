//! COPC hierarchy page layout and bounded range reads.

use std::collections::{BTreeSet, VecDeque};

use super::*;

const ENTRY_BYTES: u64 = 32;
const LEVEL_STRIDE: i32 = 4;
const TINY_PAGE: usize = 64;

#[derive(Clone, Copy)]
enum Slot {
    Data(usize),
    Stub(usize),
}

struct Page {
    root: usize,
    slots: Vec<Slot>,
    offset: u64,
}

struct Pages<'a> {
    entries: &'a [HierarchyEntry],
    pages: Vec<Page>,
    limit: usize,
    cancel: &'a CancelToken,
}

impl Pages<'_> {
    fn children(&self, index: usize) -> impl Iterator<Item = usize> + use<'_> {
        let key = self.entries[index].key;
        (0..8).filter_map(move |octant| {
            (key.d < MAX_DEPTH as i32)
                .then(|| self.entries.binary_search_by_key(&key.child(octant), |entry| entry.key).ok())
                .flatten()
        })
    }

    fn build(&mut self, root: usize) -> Result<usize> {
        self.cancel.check()?;
        let depth = self.entries[root].key.d;
        // A page must always have room for its own data and its immediate children.
        // A fully occupied octant split needs nine slots even with the test limit of eight.
        let limit = self.limit.max(1 + self.children(root).count());
        let page_index = self.pages.len();
        self.pages.push(Page { root, slots: Vec::new(), offset: 0 });
        let mut queue: VecDeque<_> = self.children(root).collect();
        let mut slots = vec![Slot::Data(root)];
        while let Some(index) = queue.pop_front() {
            let children: Vec<_> = self.children(index).collect();
            if children.is_empty()
                || (self.entries[index].key.d - depth < LEVEL_STRIDE && slots.len() + 1 + queue.len() + children.len() <= limit)
            {
                slots.push(Slot::Data(index));
                queue.extend(children);
            } else {
                slots.push(Slot::Stub(self.build(index)?));
            }
        }
        // Fold small sub-pages back into this page when their slots fit.
        let mut i = 1;
        while i < slots.len() {
            if let Slot::Stub(child) = slots[i] {
                let other_len = self.pages[child].slots.len();
                if other_len < TINY_PAGE && slots.len() - 1 + other_len <= limit {
                    slots.swap_remove(i);
                    slots.append(&mut self.pages[child].slots);
                    continue;
                }
            }
            i += 1;
        }
        slots[1..].sort_unstable_by_key(|slot| self.entries[self.index(*slot)].key);
        self.pages[page_index].slots = slots;
        Ok(page_index)
    }

    fn index(&self, slot: Slot) -> usize {
        match slot {
            Slot::Data(index) => index,
            Slot::Stub(index) => self.pages[index].root,
        }
    }
}

pub(super) fn write(
    writer: &mut impl Write,
    entries: &[HierarchyEntry],
    evlr_start: u64,
    limit: usize,
    ctx: &OptimizeContext,
    io_error: IoError<'_>,
) -> Result<(u64, u64)> {
    if entries.len() <= limit {
        let len = entries.len() as u64 * ENTRY_BYTES;
        write_header(writer, len, io_error)?;
        for (i, entry) in entries.iter().enumerate() {
            if i % CANCEL_BLOCK == 0 {
                ctx.cancel.check()?;
            }
            write_entry(writer, *entry, io_error)?;
        }
        return Ok((len, len));
    }
    let mut layout = Pages { entries, pages: Vec::new(), limit, cancel: &ctx.cancel };
    let root = layout.build(0)?;
    let mut order: Vec<_> = (0..layout.pages.len()).filter(|&i| !layout.pages[i].slots.is_empty()).collect();
    order.sort_unstable_by_key(|&i| entries[layout.pages[i].root].key);
    let start = evlr_start + 60;
    let mut at = start;
    for &i in &order {
        layout.pages[i].offset = at;
        at += layout.pages[i].slots.len() as u64 * ENTRY_BYTES;
    }
    write_header(writer, at - start, io_error)?;
    for i in order {
        ctx.cancel.check()?;
        for &slot in &layout.pages[i].slots {
            let mut entry = entries[layout.index(slot)];
            if let Slot::Stub(child) = slot {
                entry.offset = layout.pages[child].offset;
                entry.byte_size = i32::try_from(layout.pages[child].slots.len() as u64 * ENTRY_BYTES)
                    .map_err(|_| OptimizerError::TooLarge("COPC child page size exceeds i32".into()))?;
                entry.point_count = -1;
            }
            write_entry(writer, entry, io_error)?;
        }
    }
    Ok((layout.pages[root].slots.len() as u64 * ENTRY_BYTES, at - start))
}

fn write_header(writer: &mut impl Write, len: u64, io_error: IoError<'_>) -> Result<()> {
    let mut header = Vec::with_capacity(60);
    header.extend_from_slice(&0u16.to_le_bytes());
    put_text(&mut header, COPC_USER, 16);
    header.extend_from_slice(&1000u16.to_le_bytes());
    header.extend_from_slice(&len.to_le_bytes());
    put_text(&mut header, "EPT hierarchy", 32);
    writer.write_all(&header).map_err(io_error)
}

fn write_entry(writer: &mut impl Write, entry: HierarchyEntry, io_error: IoError<'_>) -> Result<()> {
    let mut bytes = [0; ENTRY_BYTES as usize];
    for (dst, value) in bytes.chunks_exact_mut(4).zip([entry.key.d, entry.key.x, entry.key.y, entry.key.z]) {
        dst.copy_from_slice(&value.to_le_bytes());
    }
    bytes[16..24].copy_from_slice(&entry.offset.to_le_bytes());
    bytes[24..28].copy_from_slice(&entry.byte_size.to_le_bytes());
    bytes[28..32].copy_from_slice(&entry.point_count.to_le_bytes());
    writer.write_all(&bytes).map_err(io_error)
}

pub(super) fn read(
    reader: &mut (impl Read + Seek),
    size: u64,
    evlr_count: u32,
    info: &mut CopcInfo,
    io_error: IoError<'_>,
) -> Result<()> {
    if info.evlr_start < u64::from(info.point_offset) {
        return Err(bad("invalid hierarchy page offset"));
    }
    let (start, end) = find_evlr(reader, size, evlr_count, info, io_error)?;
    let mut pending = vec![(NodeKey::ROOT, info.root_hier_offset, info.root_hier_size)];
    let mut pages = BTreeMap::new();
    let mut data_keys = BTreeSet::new();
    while let Some((root, offset, len)) = pending.pop() {
        if len == 0
            || !len.is_multiple_of(ENTRY_BYTES)
            || offset < start
            || offset > end
            || len > end - offset
            || pages.range(..=offset).next_back().is_some_and(|(_, &end)| end > offset)
            || pages.range(offset..).next().is_some_and(|(&start, _)| start < offset + len)
        {
            return Err(bad("invalid or repeated COPC hierarchy page range"));
        }
        pages.insert(offset, offset + len);
        reader.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        let mut has_root = false;
        let mut page_keys = BTreeSet::new();
        let mut stubs = BTreeSet::new();
        for _ in 0..len / ENTRY_BYTES {
            let mut bytes = [0u8; ENTRY_BYTES as usize];
            reader.read_exact(&mut bytes).map_err(io_error)?;
            let key = NodeKey { d: le32i(&bytes, 0), x: le32i(&bytes, 4), y: le32i(&bytes, 8), z: le32i(&bytes, 12) };
            let entry =
                HierarchyEntry { key, offset: rd_u64(&bytes, 16)?, byte_size: le32i(&bytes, 24), point_count: le32i(&bytes, 28) };
            if !key.is_valid() || !root.contains(key) || !page_keys.insert(key) {
                return Err(bad(format!("invalid or repeated hierarchy key {key:?} in page {root:?}")));
            }
            match entry.point_count {
                -1 if key != root && entry.byte_size > 0 => {
                    pending.push((key, entry.offset, entry.byte_size as u64));
                    stubs.insert(key);
                }
                0.. if entry.byte_size >= 0 => {
                    has_root |= key == root;
                    if !data_keys.insert(key) {
                        return Err(bad(format!("duplicate COPC data key {key:?}")));
                    }
                    if entry.point_count > 0
                        && (entry.byte_size == 0
                            || entry.offset < u64::from(info.point_offset) + 8
                            || entry.offset > info.evlr_start
                            || entry.byte_size as u64 > info.evlr_start - entry.offset)
                    {
                        return Err(bad(format!("invalid COPC chunk range for {key:?}")));
                    }
                    if entry.point_count == 0 && (entry.offset != 0 || entry.byte_size != 0) {
                        return Err(bad(format!("invalid empty COPC entry for {key:?}")));
                    }
                    info.entries.push(entry);
                }
                _ => return Err(bad(format!("invalid hierarchy entry for {key:?}"))),
            }
        }
        if !has_root {
            return Err(bad(format!("COPC hierarchy page is missing its root {root:?}")));
        }
        if !stubs.is_empty() {
            for mut key in page_keys {
                while key.d > root.d {
                    key = NodeKey { d: key.d - 1, x: key.x >> 1, y: key.y >> 1, z: key.z >> 1 };
                    if stubs.contains(&key) {
                        return Err(bad("a COPC hierarchy page includes descendants of one of its stubs"));
                    }
                }
            }
        }
    }
    info.entries.sort_unstable_by_key(|entry| entry.key);
    Ok(())
}

fn find_evlr(
    reader: &mut (impl Read + Seek),
    size: u64,
    count: u32,
    info: &CopcInfo,
    io_error: IoError<'_>,
) -> Result<(u64, u64)> {
    let mut at = info.evlr_start;
    for _ in 0..count {
        let start = at.checked_add(60).filter(|&start| start <= size).ok_or_else(|| bad("invalid hierarchy EVLR offset"))?;
        reader.seek(SeekFrom::Start(at)).map_err(io_error)?;
        let mut header = [0u8; 60];
        reader.read_exact(&mut header).map_err(io_error)?;
        let end =
            start.checked_add(rd_u64(&header, 20)?).filter(|&end| end <= size).ok_or_else(|| bad("truncated hierarchy EVLR"))?;
        if rd_text(&header, 2, 16)? == COPC_USER && rd_u16(&header, 18)? == 1000 && (start..end).contains(&info.root_hier_offset)
        {
            return Ok((start, end));
        }
        at = end;
    }
    Err(bad("missing COPC hierarchy EVLR"))
}
