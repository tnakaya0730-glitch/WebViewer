//! Minimal Store-only ZIP writer for `.sog` bundles.
//!
//! Method 0 (stored), general purpose flags 0, fixed DOS timestamp 1980-01-01 00:00:00,
//! flat unique names, at most 256 entries and no ZIP64 (every offset fits in `u32`).

use crate::{OptimizerError, Result};

/// Maximum number of entries accepted by the WebViewer SOG ZIP reader.
pub const MAX_ENTRIES: usize = 256;
const DOS_TIME: u16 = 0; // 00:00:00
const DOS_DATE: u16 = 1 << 5 | 1; // 1980-01-01: (year - 1980) << 9 | month << 5 | day
const VERSION: u16 = 20;

struct Central {
    name: String,
    crc: u32,
    size: u32,
    offset: u32,
}

/// Accumulates stored entries in memory and produces the archive bytes.
#[derive(Default)]
pub struct StoreZipWriter {
    out: Vec<u8>,
    entries: Vec<Central>,
}

fn small(value: usize, what: &str) -> Result<u32> {
    u32::try_from(value)
        .ok()
        .filter(|&v| v != u32::MAX)
        .ok_or_else(|| OptimizerError::TooLarge(format!("{what} needs ZIP64, which SOG bundles do not support")))
}

impl StoreZipWriter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends one stored file.
    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<()> {
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) || name.len() > 0xffff {
            return Err(OptimizerError::InvalidInput(format!("invalid flat ZIP entry name {name:?}")));
        }
        if self.entries.iter().any(|entry| entry.name == name) {
            return Err(OptimizerError::InvalidInput(format!("duplicate ZIP entry {name}")));
        }
        if self.entries.len() >= MAX_ENTRIES {
            return Err(OptimizerError::TooLarge(format!("more than {MAX_ENTRIES} ZIP entries")));
        }
        let offset = small(self.out.len(), "archive offset")?;
        let size = small(data.len(), name)?;
        let crc = crc32fast::hash(data);
        let out = &mut self.out;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        for value in [VERSION, 0, 0, DOS_TIME, DOS_DATE] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        for value in [crc, size, size] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        small(out.len(), "archive size")?;
        self.entries.push(Central { name: name.to_owned(), crc, size, offset });
        Ok(())
    }

    /// Writes the central directory and end record and returns the archive.
    pub fn finish(mut self) -> Result<Vec<u8>> {
        let start = small(self.out.len(), "central directory offset")?;
        let out = &mut self.out;
        for entry in &self.entries {
            out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            for value in [VERSION, VERSION, 0, 0, DOS_TIME, DOS_DATE] {
                out.extend_from_slice(&value.to_le_bytes());
            }
            for value in [entry.crc, entry.size, entry.size] {
                out.extend_from_slice(&value.to_le_bytes());
            }
            // name length, extra length, comment length, disk number, internal attributes
            for value in [entry.name.len() as u16, 0, 0, 0, 0] {
                out.extend_from_slice(&value.to_le_bytes());
            }
            out.extend_from_slice(&0u32.to_le_bytes()); // external attributes
            out.extend_from_slice(&entry.offset.to_le_bytes());
            out.extend_from_slice(entry.name.as_bytes());
        }
        let size = small(out.len() - start as usize, "central directory")?;
        let count = self.entries.len() as u16;
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        for value in [0u16, 0, count, count] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        Ok(self.out)
    }
}

/// Reads a Store-only archive produced by [`StoreZipWriter`] (used by tests and `inspect`).
pub fn read_store_zip(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    let bad = |m: &str| OptimizerError::InvalidInput(format!("ZIP: {m}"));
    let u16_at = |at: usize| bytes.get(at..at + 2).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or_else(|| bad("truncated"));
    let u32_at =
        |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or_else(|| bad("truncated"));
    let eocd = bytes.len().checked_sub(22).ok_or_else(|| bad("too short"))?;
    if u32_at(eocd)? != 0x0605_4b50 {
        return Err(bad("missing end of central directory"));
    }
    let count = u16_at(eocd + 10)? as usize;
    let mut at = u32_at(eocd + 16)? as usize;
    let mut files = Vec::with_capacity(count);
    for _ in 0..count {
        if u32_at(at)? != 0x0201_4b50 || u16_at(at + 10)? != 0 {
            return Err(bad("unsupported central entry"));
        }
        let size = u32_at(at + 24)? as usize;
        let name_len = u16_at(at + 28)? as usize;
        let extra = u16_at(at + 30)? as usize + u16_at(at + 32)? as usize;
        let offset = u32_at(at + 42)? as usize;
        let name = String::from_utf8(bytes.get(at + 46..at + 46 + name_len).ok_or_else(|| bad("name"))?.to_vec())
            .map_err(|_| bad("name is not UTF-8"))?;
        let data_at = offset + 30 + u16_at(offset + 26)? as usize + u16_at(offset + 28)? as usize;
        let data = bytes.get(data_at..data_at + size).ok_or_else(|| bad("payload"))?.to_vec();
        if crc32fast::hash(&data) != u32_at(at + 16)? {
            return Err(bad("CRC mismatch"));
        }
        files.push((name, data));
        at += 46 + name_len + extra;
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_a_store_only_archive_with_fixed_timestamps() {
        let mut zip = StoreZipWriter::new();
        zip.add("meta.json", b"{\"version\":2}").unwrap();
        zip.add("means_l.webp", &[1, 2, 3, 4, 5]).unwrap();
        assert!(zip.add("meta.json", b"").is_err());
        assert!(zip.add("dir/x", b"").is_err());
        assert!(zip.add("..", b"").is_err());
        let bytes = zip.finish().unwrap();
        // Local header: method 0, flags 0, DOS time 0, DOS date 1980-01-01.
        assert_eq!(&bytes[0..4], &[0x50, 0x4b, 3, 4]);
        assert_eq!(u16::from_le_bytes([bytes[6], bytes[7]]), 0);
        assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 0);
        assert_eq!(u16::from_le_bytes([bytes[10], bytes[11]]), 0);
        assert_eq!(u16::from_le_bytes([bytes[12], bytes[13]]), 0x21);
        let files = read_store_zip(&bytes).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0], ("meta.json".to_string(), b"{\"version\":2}".to_vec()));
        assert_eq!(files[1].1, vec![1, 2, 3, 4, 5]);
        let mut again = StoreZipWriter::new();
        again.add("meta.json", b"{\"version\":2}").unwrap();
        again.add("means_l.webp", &[1, 2, 3, 4, 5]).unwrap();
        assert_eq!(again.finish().unwrap(), bytes, "archives are deterministic");
    }

    #[test]
    fn limits_entry_count() {
        let mut zip = StoreZipWriter::new();
        for i in 0..MAX_ENTRIES {
            zip.add(&format!("f{i}"), b"").unwrap();
        }
        assert!(matches!(zip.add("overflow", b""), Err(OptimizerError::TooLarge(_))));
    }
}
