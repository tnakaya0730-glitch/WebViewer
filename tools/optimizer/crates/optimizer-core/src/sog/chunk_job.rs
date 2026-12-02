use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use super::{
    CancelToken, OptimizerError, Result, SH_COEFFICIENTS, Splats, bad, encode_sog,
    memory::{BUCKET_WRITER_BYTES, CACHE_SAFE_SPLATS},
    ply::MAX_FIELDS,
    spill::{Codec, MAX_RECORD_BYTES},
};

const MAGIC: &[u8; 4] = b"SGJ1";
const MAX_NAME: usize = 128;

#[cfg(any(target_os = "wasi", test))]
pub(super) fn write_job(path: &Path, name: &str, palette: usize, points: &[Splats], count: usize) -> Result<()> {
    use std::io::{BufWriter, Write};
    debug_assert!(!points.is_empty() && name.len() <= MAX_NAME && count <= CACHE_SAFE_SPLATS);
    let coefficients = points[0].coefficients;
    let io_error = |e| OptimizerError::io(path, e);
    let mut writer = BufWriter::with_capacity(BUCKET_WRITER_BYTES, File::create(path).map_err(io_error)?);
    writer.write_all(MAGIC).map_err(io_error)?;
    writer.write_all(&(count as u32).to_le_bytes()).map_err(io_error)?;
    writer.write_all(&(palette.clamp(1, super::MAX_PALETTE) as u16).to_le_bytes()).map_err(io_error)?;
    writer.write_all(&[coefficients as u8, name.len() as u8]).map_err(io_error)?;
    writer.write_all(name.as_bytes()).map_err(io_error)?;
    let codec = Codec::new(coefficients);
    let mut bytes = [0; MAX_RECORD_BYTES];
    let mut values = [0.0; MAX_FIELDS];
    for splats in points {
        for i in 0..splats.len() {
            splats.record(i, &mut values);
            writer.write_all(codec.pack(&values, None, &mut bytes)).map_err(io_error)?;
        }
    }
    writer.flush().map_err(io_error)
}

/// Encodes a serialized Streamed SOG chunk into a fresh directory.
pub fn encode_chunk_job(path: &Path, out: &Path, cancel: &CancelToken) -> Result<usize> {
    let io_error = |e| OptimizerError::io(path, e);
    let file = File::open(path).map_err(io_error)?;
    let size = file.metadata().map_err(io_error)?.len();
    let mut reader = BufReader::with_capacity(BUCKET_WRITER_BYTES, file);
    let mut header = [0; 12];
    reader.read_exact(&mut header).map_err(io_error)?;
    let count = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
    let palette = u16::from_le_bytes(header[8..10].try_into().unwrap()) as usize;
    let coefficients = header[10] as usize;
    let name_len = header[11] as usize;
    if &header[..4] != MAGIC
        || count == 0
        || count > CACHE_SAFE_SPLATS
        || palette == 0
        || !SH_COEFFICIENTS.contains(&coefficients)
        || !(1..=MAX_NAME).contains(&name_len)
    {
        return Err(bad("invalid SOG chunk job header"));
    }
    let codec = Codec::new(coefficients);
    let stride = codec.stride(false);
    if size != (header.len() + name_len + count * stride) as u64 {
        return Err(bad("incomplete SOG chunk job"));
    }
    let mut name = [0; MAX_NAME];
    reader.read_exact(&mut name[..name_len]).map_err(io_error)?;
    if !name[..name_len].iter().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || out.file_name().and_then(|name| name.to_str()).map(str::as_bytes) != Some(&name[..name_len])
    {
        return Err(bad("SOG chunk job name does not match its output directory"));
    }
    let mut points = Splats::with_capacity(coefficients, count);
    let mut bytes = [0; MAX_RECORD_BYTES];
    let mut values = [0.0; MAX_FIELDS];
    for i in 0..count {
        if i.is_multiple_of(super::CANCEL_STRIDE) {
            cancel.check()?;
        }
        reader.read_exact(&mut bytes[..stride]).map_err(io_error)?;
        codec.unpack(&bytes[..stride], &mut values);
        if values[..stride / 4].iter().any(|value| !value.is_finite()) {
            return Err(bad("non-finite value in SOG chunk job"));
        }
        points.push_record(&values);
    }
    drop(reader);
    let files = encode_sog(&points, palette, cancel)?;
    let output = crate::atomic::PartialDir::direct(out)?;
    for (name, bytes) in files.files {
        output.write_cancellable(&name, &bytes, cancel)?;
    }
    output.commit()?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialized_job_matches_direct_chunk_encoding() {
        let dir = crate::atomic::ScratchDir::new(Path::new("job"), Some(&std::env::temp_dir())).unwrap();
        let input = dir.path().join("0.bin");
        let output = dir.path().join("lod2_0");
        let mut points = Splats::with_capacity(3, 1);
        points.push_record(&[0.0; MAX_FIELDS]);
        let cancel = CancelToken::new();
        let encoded = encode_sog(&points, 16, &cancel).unwrap();
        write_job(&input, "lod2_0", 16, &[points], 1).unwrap();
        assert_eq!(encode_chunk_job(&input, &output, &cancel).unwrap(), 1);
        for (name, bytes) in encoded.files {
            assert_eq!(std::fs::read(output.join(name)).unwrap(), bytes);
        }
        assert!(encode_chunk_job(&input, &dir.path().join("wrong"), &cancel).is_err());
    }
}
