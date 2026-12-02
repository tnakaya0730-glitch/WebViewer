use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use super::{CANCEL_STRIDE, CancelToken, OptimizerError, Result, Splats, bad};

const HEADER_LIMIT: u64 = 1024 * 1024;
pub(super) const BASE_FIELDS: usize = 14;
pub(super) const MAX_FIELDS: usize = BASE_FIELDS + 45;
pub(super) type Record = [f32; MAX_FIELDS];

pub(crate) fn header_bytes(reader: &mut impl BufRead) -> std::io::Result<Vec<u8>> {
    let mut reader = reader.take(HEADER_LIMIT);
    let mut header = Vec::new();
    let mut start = 0;
    while reader.read_until(b'\n', &mut header)? != 0 {
        if matches!(&header[start..], b"end_header\n" | b"end_header\r\n") {
            return Ok(header);
        }
        start = header.len();
    }
    Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "missing PLY end_header within 1 MiB"))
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
    count: u64,
    properties: Vec<(String, Scalar)>,
}

pub(crate) struct Layout {
    pub count: u64,
    pub coefficients: usize,
    start: u64,
    stride: usize,
    fields: Vec<(usize, Scalar)>,
}

impl Layout {
    pub(crate) fn parse(header: &[u8], file_len: u64) -> Result<Self> {
        let mut lines = std::str::from_utf8(header).map_err(|_| bad("PLY header is not UTF-8"))?.lines();
        if lines.next() != Some("ply") {
            return Err(bad("not a PLY file"));
        }
        let mut elements = Vec::<Element>::new();
        let mut format_ok = false;
        for line in lines {
            let words: Vec<_> = line.split_whitespace().collect();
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
        let header_end = header.len() as u64;
        let mut start = header_end;
        let mut vertex = None;
        for element in &elements {
            // The number of properties is bounded by the header byte limit.
            let stride: usize = element.properties.iter().map(|(_, s)| s.size()).sum();
            let size = (stride as u64).checked_mul(element.count).ok_or_else(|| bad("PLY element too large"))?;
            let end = start.checked_add(size).ok_or_else(|| bad("PLY element offset overflow"))?;
            if end > file_len {
                return Err(bad("PLY vertex data is truncated"));
            }
            if element.name == "vertex" {
                vertex = Some((element, stride));
                break;
            }
            start = end;
        }
        let (element, stride) = vertex.ok_or_else(|| bad("PLY has no vertex element"))?;
        if element.properties.iter().any(|(name, _)| name.starts_with("packed_") || name == "min_x") {
            return Err(OptimizerError::UnsupportedInput("compressed PLY splats".into()));
        }
        let mut offsets = BTreeMap::new();
        let mut offset = 0;
        for (name, scalar) in &element.properties {
            offsets.insert(name.as_str(), (offset, *scalar));
            offset += scalar.size();
        }
        let field = |name: &str| offsets.get(name).copied().ok_or_else(|| bad(format!("PLY is missing property {name}")));
        let mut fields = [
            "x", "y", "z", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3", "f_dc_0", "f_dc_1", "f_dc_2",
            "opacity",
        ]
        .into_iter()
        .map(field)
        .collect::<Result<Vec<_>>>()?;
        let rest_count = (0..).take_while(|i| offsets.contains_key(format!("f_rest_{i}").as_str())).count();
        if ![0, 9, 24, 45].contains(&rest_count)
            || offsets.keys().filter(|name| name.starts_with("f_rest_")).count() != rest_count
        {
            return Err(bad(format!("invalid f_rest properties ({rest_count} contiguous coefficients)")));
        }
        for i in 0..rest_count {
            fields.push(field(&format!("f_rest_{i}"))?);
        }
        Ok(Self { count: element.count, coefficients: rest_count / 3, start, stride, fields })
    }

    fn scan(
        &self,
        reader: &mut impl Read,
        cancel: &CancelToken,
        io_error: impl Fn(std::io::Error) -> OptimizerError,
        mut visit: impl FnMut(&Record) -> Result<()>,
    ) -> Result<u64> {
        cancel.check()?;
        let mut bytes = vec![0; self.stride];
        let mut record = [0.0; MAX_FIELDS];
        let mut dropped = 0;
        for i in 0..self.count {
            if i % CANCEL_STRIDE as u64 == 0 {
                cancel.check()?;
            }
            reader.read_exact(&mut bytes).map_err(&io_error)?;
            for (value, &(at, scalar)) in record.iter_mut().zip(&self.fields) {
                *value = scalar.read(&bytes[at..]);
            }
            if record.iter().all(|v| v.is_finite()) {
                visit(&record)?;
            } else {
                dropped += 1;
            }
        }
        cancel.check()?;
        if dropped == self.count {
            return Err(bad("the PLY contains no finite splats"));
        }
        Ok(dropped)
    }
}

pub(super) struct PlyFile {
    path: PathBuf,
    reader: BufReader<File>,
    pub layout: Layout,
}

impl PlyFile {
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).map_err(|e| OptimizerError::io(path, e))?;
        let len = file.metadata().map_err(|e| OptimizerError::io(path, e))?.len();
        let mut reader = BufReader::with_capacity(128 * 1024, file);
        let header = header_bytes(&mut reader).map_err(|e| bad(e.to_string()))?;
        let layout = Layout::parse(&header, len)?;
        Ok(Self { path: path.to_owned(), reader, layout })
    }

    pub fn scan(&mut self, cancel: &CancelToken, visit: impl FnMut(&Record) -> Result<()>) -> Result<u64> {
        let io_error = |e| OptimizerError::io(&self.path, e);
        self.reader.seek(SeekFrom::Start(self.layout.start)).map_err(io_error)?;
        self.layout.scan(&mut self.reader, cancel, io_error, visit)
    }

    pub fn collect(&mut self, cancel: &CancelToken) -> Result<(Splats, u64)> {
        let count = usize::try_from(self.layout.count).map_err(|_| OptimizerError::TooLarge("PLY has too many splats".into()))?;
        let mut splats = Splats::with_capacity(self.layout.coefficients, count);
        let dropped = self.scan(cancel, |record| {
            splats.push_record(record);
            Ok(())
        })?;
        Ok((splats, dropped))
    }
}

pub(super) fn read_slice(bytes: &[u8], cancel: &CancelToken) -> Result<(Splats, usize)> {
    let mut reader = Cursor::new(bytes);
    let header = header_bytes(&mut reader).map_err(|e| bad(e.to_string()))?;
    let layout = Layout::parse(&header, bytes.len() as u64)?;
    reader.set_position(layout.start);
    let mut splats = Splats::with_capacity(layout.coefficients, layout.count as usize);
    let dropped = layout.scan(
        &mut reader,
        cancel,
        |e| bad(e.to_string()),
        |record| {
            splats.push_record(record);
            Ok(())
        },
    )?;
    Ok((splats, dropped as usize))
}
