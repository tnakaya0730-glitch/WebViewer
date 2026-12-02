use std::fs::File;
use std::io::{self, Read};
#[cfg(feature = "sog")]
use std::io::{BufReader, Cursor};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::{OptimizerError, Result};

const HEADER_LIMIT: usize = 64 * 1024;
const LOD_META_LIMIT: usize = 32 * 1024 * 1024;

/// Asset formats recognized without decoding their geometry or textures.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AssetFormat {
    Copc,
    Las,
    Laz,
    Glb,
    Ply,
    Sog,
    StreamedSog,
    #[serde(rename = "3dtiles")]
    Tileset,
}

/// Counts are present when the relevant metadata fits in the bounded header.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetHeader {
    pub format: AssetFormat,
    pub size_bytes: u64,
    pub vertex_count: Option<u64>,
    pub point_count: Option<u64>,
    pub splat_count: Option<u64>,
    pub sh_bands: Option<u8>,
}

fn bytes<const N: usize>(data: &[u8], offset: usize) -> Option<[u8; N]> {
    data.get(offset..offset + N)?.try_into().ok()
}

fn read_prefix(file: &mut File, data: &mut Vec<u8>, length: usize) -> io::Result<()> {
    let remaining = length.saturating_sub(data.len());
    file.take(remaining as u64).read_to_end(data)?;
    Ok(())
}

fn glb_vertices(data: &[u8]) -> Option<u64> {
    let length = u32::from_le_bytes(bytes(data, 12)?) as usize;
    if data.get(16..20)? != b"JSON" {
        return None;
    }
    let json: Value = serde_json::from_slice(data.get(20..20_usize.checked_add(length)?)?).ok()?;
    let mut positions = std::collections::HashSet::new();
    for mesh in json.get("meshes")?.as_array()? {
        for primitive in mesh.get("primitives")?.as_array()? {
            if let Some(index) = primitive["attributes"]["POSITION"].as_u64().and_then(|n| usize::try_from(n).ok()) {
                positions.insert(index);
            }
        }
    }
    positions.into_iter().try_fold(0u64, |sum, index| sum.checked_add(json["accessors"][index]["count"].as_u64()?))
}

#[cfg(feature = "sog")]
fn ply_vertices(bytes: &[u8]) -> Option<(u64, bool)> {
    let header = std::str::from_utf8(bytes).ok()?;
    let mut vertices = None;
    let mut gaussian = false;
    let mut in_vertex = false;
    for line in header.lines() {
        let mut words = line.split_ascii_whitespace();
        match words.next() {
            Some("element") => {
                in_vertex = words.next() == Some("vertex");
                if in_vertex {
                    vertices = words.next().and_then(|word| word.parse().ok());
                }
            }
            Some("property") if in_vertex && words.last() == Some("f_dc_0") => gaussian = true,
            _ => {}
        }
    }
    vertices.map(|count| (count, gaussian))
}

fn sog_meta(file: &mut File, data: &mut Vec<u8>) -> io::Result<Option<Value>> {
    // The optimizer writes meta.json first, using a Store local file header.
    // Other ZIP layouts or compressed metadata can still be identified by format.
    read_prefix(file, data, 30)?;
    let Some((size, name_len, extra_len)) = (|| {
        Some((
            u32::from_le_bytes(bytes(data, 18)?) as usize,
            u16::from_le_bytes(bytes(data, 26)?) as usize,
            u16::from_le_bytes(bytes(data, 28)?) as usize,
        ))
    })() else {
        return Ok(None);
    };
    if bytes(data, 8).map(u16::from_le_bytes) != Some(0) || name_len != "meta.json".len() {
        return Ok(None);
    }
    let start = 30 + name_len + extra_len;
    let Some(end) = start.checked_add(size).filter(|&end| end <= HEADER_LIMIT) else { return Ok(None) };
    read_prefix(file, data, end)?;
    if data.get(30..30 + name_len) != Some(b"meta.json") {
        return Ok(None);
    }
    Ok(data.get(start..end).and_then(|meta| serde_json::from_slice(meta).ok()))
}

fn streamed_splats(node: &Value) -> Option<u64> {
    if let Some(children) = node["children"].as_array().filter(|children| !children.is_empty()) {
        return children.iter().try_fold(0u64, |sum, child| sum.checked_add(streamed_splats(child)?));
    }
    node["lods"]
        .as_object()?
        .iter()
        .filter_map(|(level, record)| Some((level.parse::<u32>().ok()?, record["count"].as_u64()?)))
        .min_by_key(|&(level, _)| level)
        .map(|(_, count)| count)
}

/// Inspects metadata without decoding asset payloads. Reads up to 32 MiB for Streamed SOG
/// manifests, 1 MiB for PLY headers, and 64 KiB for other formats.
pub fn inspect_header(path: &Path) -> Result<AssetHeader> {
    let from_io = |error| OptimizerError::io(path, error);
    let mut file = File::open(path).map_err(from_io)?;
    let metadata = file.metadata().map_err(from_io)?;
    if !metadata.is_file() {
        return Err(OptimizerError::UnsupportedInput("expected a regular asset file".into()));
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    let invalid = || OptimizerError::InvalidInput(format!("invalid or incomplete header in {name}"));
    let mut data = Vec::new();
    read_prefix(&mut file, &mut data, 4).map_err(from_io)?;
    let mut vertex_count = None;
    let mut point_count = None;
    let mut splat_count = None;
    #[cfg(feature = "sog")]
    let mut sh_bands = None;
    #[cfg(not(feature = "sog"))]
    let sh_bands = None;
    let format = match data.as_slice() {
        b"LASF" => {
            read_prefix(&mut file, &mut data, 227).map_err(from_io)?;
            let legacy = u32::from_le_bytes(bytes(&data, 107).ok_or_else(invalid)?) as u64;
            let header_size = u16::from_le_bytes(bytes(&data, 94).ok_or_else(invalid)?) as usize;
            let vlrs = u32::from_le_bytes(bytes(&data, 100).ok_or_else(invalid)?);
            let extended = data[25] >= 4 && header_size >= 375;
            let size = if vlrs > 0 {
                header_size + 20
            } else if extended {
                375
            } else {
                227
            };
            read_prefix(&mut file, &mut data, size.min(HEADER_LIMIT)).map_err(from_io)?;
            point_count = if extended { bytes(&data, 247).map(u64::from_le_bytes).filter(|&n| n != 0) } else { None };
            point_count = point_count.or(Some(legacy));
            if vlrs > 0
                && data.get(header_size + 2..header_size + 18).is_some_and(|user| user.starts_with(b"copc\0"))
                && bytes(&data, header_size + 18).map(u16::from_le_bytes) == Some(1)
            {
                AssetFormat::Copc
            } else if data[104] & 0xc0 != 0 || name.ends_with(".laz") {
                AssetFormat::Laz
            } else {
                AssetFormat::Las
            }
        }
        b"glTF" => {
            read_prefix(&mut file, &mut data, 20).map_err(from_io)?;
            let length = u32::from_le_bytes(bytes(&data, 12).ok_or_else(invalid)?) as usize;
            if let Some(end) = 20_usize.checked_add(length).filter(|&end| end <= HEADER_LIMIT) {
                read_prefix(&mut file, &mut data, end).map_err(from_io)?;
                vertex_count = glb_vertices(&data);
            }
            AssetFormat::Glb
        }
        b"PK\x03\x04" if name.ends_with(".sog") => {
            splat_count = sog_meta(&mut file, &mut data).map_err(from_io)?.and_then(|meta| meta["count"].as_u64());
            AssetFormat::Sog
        }
        #[cfg(feature = "sog")]
        b"ply\n" | b"ply\r" => {
            let mut reader = BufReader::with_capacity(1024, Cursor::new(data).chain(file));
            let header = crate::sog::ply::header_bytes(&mut reader)
                .map_err(|error| if error.kind() == io::ErrorKind::InvalidData { invalid() } else { from_io(error) })?;
            if let Ok(layout) = crate::sog::ply::Layout::parse(&header, metadata.len()) {
                vertex_count = Some(layout.count);
                splat_count = Some(layout.count);
                sh_bands = Some(crate::sog::sh_bands(layout.coefficients));
            } else {
                let (vertices, gaussian) = ply_vertices(&header).ok_or_else(invalid)?;
                vertex_count = Some(vertices);
                splat_count = gaussian.then_some(vertices);
            }
            AssetFormat::Ply
        }
        _ if name == "tileset.json" => AssetFormat::Tileset,
        _ if name == "lod-meta.json" => {
            // Skip parsing when the manifest exceeds the inspection budget.
            if metadata.len() <= LOD_META_LIMIT as u64 {
                read_prefix(&mut file, &mut data, LOD_META_LIMIT).map_err(from_io)?;
                let meta: Option<Value> = serde_json::from_slice(&data).ok();
                splat_count = meta.and_then(|meta| streamed_splats(&meta["tree"]));
            }
            AssetFormat::StreamedSog
        }
        _ if name == "meta.json" => {
            read_prefix(&mut file, &mut data, HEADER_LIMIT).map_err(from_io)?;
            let meta: Option<Value> = serde_json::from_slice(&data).ok();
            splat_count = meta.and_then(|meta| meta["count"].as_u64());
            AssetFormat::Sog
        }
        _ => return Err(OptimizerError::UnsupportedInput(format!("cannot inspect {name}"))),
    };
    Ok(AssetHeader { format, size_bytes: metadata.len(), vertex_count, point_count, splat_count, sh_bands })
}
