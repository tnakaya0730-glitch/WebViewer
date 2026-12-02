//! GLB to 3D Tiles 1.1 (`tileset.json` + GLB tiles) with a pure-Rust vertex clustering HLOD.
//!
//! Coordinate contract (`tilesetLoader.ts`): GLB vertices stay Y-up; each tile GLB stores its
//! `f64` RTC centre as the root node `translation`; `tileset.json` bounding boxes are Z-up:
//! Y-up centre `(cx, cy, cz)` / half sizes `(hx, hy, hz)` -> `[cx, -cz, cy, hx,0,0, 0,hz,0, 0,0,hy]`.
//!
//! Textures: every unique source image is written once to `tiles/textures/<n>.<ext>` and every
//! tile GLB references it through the relative `images[].uri` `textures/<n>.<ext>` (resolved
//! against the tile URL by `glbLoader.ts`), so shared textures are never duplicated per tile.
//!
//! Feature IDs (`EXT_mesh_features` / `_BATCHID`): explicit IDs keep their values; primitives
//! without IDs get synthesized per-node IDs in a disjoint range above the largest explicit ID;
//! `nullFeatureId` vertices stay null. `_FEATURE_ID_0` is `UNSIGNED_SHORT` when every value fits
//! 16 bits and `FLOAT` (exact up to 2^24) otherwise; larger ID sets are densely renumbered.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use serde::Serialize;
use serde_json::{Value, json};

use crate::atomic::PartialDir;
use crate::{OptimizeContext, OptimizeReport, OptimizerError, Pipeline, Result, Stage};

/// Limits enforced by `tilesetLoader.ts`.
pub const MAX_TILES_PER_FILE: usize = 50_000;
pub const MAX_TILE_DEPTH: usize = 64;
pub const MAX_EXTERNAL_DEPTH: usize = 16;
/// Root centres farther than this switch the loader to its ECEF/ENU path.
pub const ECEF_THRESHOLD_M: f64 = 5_000_000.0;
const GLB_MAGIC: u32 = 0x4654_6C67;
const CHUNK_JSON: u32 = 0x4E4F_534A;
const CHUNK_BIN: u32 = 0x004E_4942;
/// Largest integer a `FLOAT` vertex attribute represents exactly (2^24).
pub const MAX_FLOAT_FEATURE_ID: u64 = 1 << 24;
/// In-memory marker of a vertex whose source feature ID equals the primitive's `nullFeatureId`.
pub const NULL_FEATURE: u32 = u32::MAX;
/// Shared image directory, next to the tile GLBs (`tiles/textures/<n>.<ext>`).
pub const TEXTURE_DIR: &str = "textures";
const TILE_DIR: &str = "tiles";

fn bad(message: impl Into<String>) -> OptimizerError {
    OptimizerError::InvalidInput(message.into())
}
fn unsupported(message: impl Into<String>) -> OptimizerError {
    OptimizerError::UnsupportedInput(message.into())
}

// ---------------------------------------------------------------------------------------------
// GLB container
// ---------------------------------------------------------------------------------------------

/// Splits a GLB into its JSON document and BIN chunk.
pub fn parse_glb(bytes: &[u8]) -> Result<(Value, Vec<u8>)> {
    let u32_at = |at: usize| -> Result<u32> {
        bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or_else(|| bad("GLB is truncated"))
    };
    if u32_at(0)? != GLB_MAGIC || u32_at(4)? != 2 {
        return Err(bad("not a glTF 2.0 binary (GLB) file"));
    }
    let total = (u32_at(8)? as usize).min(bytes.len());
    let mut at = 12;
    let mut json = None;
    let mut bin = Vec::new();
    while at + 8 <= total {
        let len = u32_at(at)? as usize;
        let kind = u32_at(at + 4)?;
        let data = bytes.get(at + 8..at + 8 + len).ok_or_else(|| bad("GLB chunk is truncated"))?;
        match kind {
            CHUNK_JSON if json.is_none() => {
                json = Some(serde_json::from_slice::<Value>(data).map_err(|e| bad(format!("GLB JSON: {e}")))?);
            }
            CHUNK_BIN if bin.is_empty() => bin = data.to_vec(),
            _ => {}
        }
        at += 8 + len.div_ceil(4) * 4;
    }
    Ok((json.ok_or_else(|| bad("GLB has no JSON chunk"))?, bin))
}

/// Builds a GLB from a JSON document and a BIN chunk (both padded to 4 bytes).
pub fn write_glb(json: &Value, bin: &[u8]) -> Result<Vec<u8>> {
    let mut text = serde_json::to_vec(json).map_err(|e| OptimizerError::Encode(e.to_string()))?;
    while text.len() % 4 != 0 {
        text.push(b' ');
    }
    let mut payload = bin.to_vec();
    while !payload.len().is_multiple_of(4) {
        payload.push(0);
    }
    let total = 12 + 8 + text.len() + if payload.is_empty() { 0 } else { 8 + payload.len() };
    let mut out = Vec::with_capacity(total);
    for value in [GLB_MAGIC, 2, total as u32, text.len() as u32, CHUNK_JSON] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&text);
    if !payload.is_empty() {
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&CHUNK_BIN.to_le_bytes());
        out.extend_from_slice(&payload);
    }
    Ok(out)
}

fn index(value: &Value) -> Option<usize> {
    value.as_u64().map(|v| v as usize)
}

fn component_size(component: u64) -> Result<usize> {
    Ok(match component {
        5120 | 5121 => 1,
        5122 | 5123 => 2,
        5125 | 5126 => 4,
        other => return Err(bad(format!("unsupported accessor component type {other}"))),
    })
}

/// Reads an accessor into `count` rows of `components` `f64` values (normalization applied).
pub fn read_accessor(json: &Value, bin: &[u8], accessor: usize) -> Result<Vec<Vec<f64>>> {
    let a = json["accessors"].get(accessor).ok_or_else(|| bad(format!("missing accessor {accessor}")))?;
    if a.get("sparse").is_some() {
        return Err(unsupported("sparse accessors"));
    }
    let count = a["count"].as_u64().ok_or_else(|| bad("accessor without count"))? as usize;
    let components = match a["type"].as_str().unwrap_or("") {
        "SCALAR" => 1,
        "VEC2" => 2,
        "VEC3" => 3,
        "VEC4" => 4,
        "MAT4" => 16,
        other => return Err(bad(format!("unsupported accessor type {other}"))),
    };
    let component = a["componentType"].as_u64().unwrap_or(0);
    let size = component_size(component)?;
    let normalized = a["normalized"].as_bool().unwrap_or(false);
    let Some(view_index) = index(&a["bufferView"]) else {
        return Ok(vec![vec![0.0; components]; count]);
    };
    let view = json["bufferViews"].get(view_index).ok_or_else(|| bad("missing bufferView"))?;
    if index(&view["buffer"]) != Some(0) || json["buffers"][0].get("uri").is_some() {
        return Err(unsupported("external glTF buffers (only the GLB BIN chunk is supported)"));
    }
    let start = index(&view["byteOffset"]).unwrap_or(0) + index(&a["byteOffset"]).unwrap_or(0);
    let stride = index(&view["byteStride"]).unwrap_or(components * size);
    let mut rows = Vec::with_capacity(count);
    for i in 0..count {
        let at = start + i * stride;
        let raw = bin.get(at..at + components * size).ok_or_else(|| bad("accessor exceeds the BIN chunk"))?;
        rows.push(
            raw.chunks_exact(size)
                .map(|b| {
                    let (v, max) = match component {
                        5120 => (b[0] as i8 as f64, 127.0),
                        5121 => (b[0] as f64, 255.0),
                        5122 => (i16::from_le_bytes([b[0], b[1]]) as f64, 32767.0),
                        5123 => (u16::from_le_bytes([b[0], b[1]]) as f64, 65535.0),
                        5125 => (u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64, 4294967295.0),
                        _ => (f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64, 1.0),
                    };
                    if normalized && component != 5126 { (v / max).max(-1.0) } else { v }
                })
                .collect(),
        );
    }
    Ok(rows)
}

// ---------------------------------------------------------------------------------------------
// Scene baking
// ---------------------------------------------------------------------------------------------

type Mat4 = [f64; 16]; // column-major

const IDENTITY: Mat4 = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];

fn multiply(a: &Mat4, b: &Mat4) -> Mat4 {
    std::array::from_fn(|i| {
        let (c, r) = (i / 4, i % 4);
        (0..4).map(|k| a[k * 4 + r] * b[c * 4 + k]).sum()
    })
}

fn local_matrix(node: &Value) -> Result<Mat4> {
    if let Some(m) = node.get("matrix") {
        let values: Vec<f64> = m.as_array().map(|a| a.iter().filter_map(Value::as_f64).collect()).unwrap_or_default();
        if values.len() != 16 || !values.iter().all(|v| v.is_finite()) {
            return Err(bad("invalid node matrix"));
        }
        return Ok(std::array::from_fn(|i| values[i]));
    }
    let vec = |key: &str, default: &[f64]| -> Vec<f64> {
        node.get(key)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_f64).collect())
            .filter(|v: &Vec<f64>| v.len() == default.len())
            .unwrap_or_else(|| default.to_vec())
    };
    let t = vec("translation", &[0.0; 3]);
    let q = vec("rotation", &[0.0, 0.0, 0.0, 1.0]);
    let s = vec("scale", &[1.0; 3]);
    let (x, y, z, w) = (q[0], q[1], q[2], q[3]);
    let r = [
        1.0 - 2.0 * (y * y + z * z),
        2.0 * (x * y + z * w),
        2.0 * (x * z - y * w),
        2.0 * (x * y - z * w),
        1.0 - 2.0 * (x * x + z * z),
        2.0 * (y * z + x * w),
        2.0 * (x * z + y * w),
        2.0 * (y * z - x * w),
        1.0 - 2.0 * (x * x + y * y),
    ];
    Ok([
        r[0] * s[0],
        r[1] * s[0],
        r[2] * s[0],
        0.0,
        r[3] * s[1],
        r[4] * s[1],
        r[5] * s[1],
        0.0,
        r[6] * s[2],
        r[7] * s[2],
        r[8] * s[2],
        0.0,
        t[0],
        t[1],
        t[2],
        1.0,
    ])
}

fn transform_point(m: &Mat4, p: [f64; 3]) -> [f64; 3] {
    std::array::from_fn(|r| m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r])
}

fn determinant3(m: &Mat4) -> f64 {
    m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2])
}

/// Cofactor matrix of the linear part: `cof(M) * n` points along the transformed normal (times det sign).
fn normal_matrix(m: &Mat4) -> [f64; 9] {
    let a = |r: usize, c: usize| m[c * 4 + r];
    let cof = |r: usize, c: usize| {
        let rows: Vec<usize> = (0..3).filter(|&i| i != r).collect();
        let cols: Vec<usize> = (0..3).filter(|&i| i != c).collect();
        let minor = a(rows[0], cols[0]) * a(rows[1], cols[1]) - a(rows[0], cols[1]) * a(rows[1], cols[0]);
        if (r + c).is_multiple_of(2) { minor } else { -minor }
    };
    let sign = determinant3(m).signum();
    std::array::from_fn(|i| cof(i / 3, i % 3) * sign)
}

fn normalize(v: [f64; 3]) -> Option<[f64; 3]> {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    (len > 0.0 && len.is_finite()).then(|| [v[0] / len, v[1] / len, v[2] / len])
}

/// Output primitive grouping key: material plus the attribute set it needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GroupKey {
    pub material: Option<usize>,
    pub normal: bool,
    pub uv: bool,
    pub color: bool,
}

/// World-space (Y-up, `f64`) triangle soup with one vertex record per corner source vertex.
#[derive(Default)]
pub struct Soup {
    pub groups: Vec<GroupKey>,
    pub position: Vec<[f64; 3]>,
    pub normal: Vec<[f32; 3]>,
    pub uv: Vec<[f32; 2]>,
    pub color: Vec<[f32; 4]>,
    pub feature: Vec<u32>,
    pub triangles: Vec<([u32; 3], u32)>,
}

impl Soup {
    fn group(&mut self, key: GroupKey) -> u32 {
        match self.groups.iter().position(|&g| g == key) {
            Some(i) => i as u32,
            None => {
                self.groups.push(key);
                (self.groups.len() - 1) as u32
            }
        }
    }

    fn centroid(&self, t: usize) -> [f64; 3] {
        let [a, b, c] = self.triangles[t].0;
        std::array::from_fn(|i| {
            (self.position[a as usize][i] + self.position[b as usize][i] + self.position[c as usize][i]) / 3.0
        })
    }
}

fn triangulate(indices: &[u32], mode: u64) -> Option<Vec<[u32; 3]>> {
    match mode {
        4 => Some(indices.chunks_exact(3).map(|t| [t[0], t[1], t[2]]).collect()),
        5 => Some(
            (2..indices.len())
                .map(|i| {
                    if i % 2 == 1 {
                        [indices[i - 1], indices[i - 2], indices[i]]
                    } else {
                        [indices[i - 2], indices[i - 1], indices[i]]
                    }
                })
                .collect(),
        ),
        6 => Some((2..indices.len()).map(|i| [indices[0], indices[i - 1], indices[i]]).collect()),
        _ => None,
    }
}

/// Parsed and baked input model.
pub struct Model {
    pub json: Value,
    pub bin: Vec<u8>,
    pub soup: Soup,
    pub warnings: Vec<String>,
}

/// Source of one baked vertex feature ID, resolved into `Soup::feature` after baking.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RawFeature {
    /// An explicit (attribute, `_BATCHID` or implicit vertex index) ID.
    Explicit(u32),
    /// The primitive has no IDs: synthesized from the glTF node index.
    Node(u32),
    /// Equal to the primitive's `nullFeatureId`.
    Null,
}

/// Resolves raw feature sources: synthesized node IDs start above the largest explicit ID so the
/// two namespaces never collide; ID sets reaching 2^24 are densely renumbered (order preserved).
fn resolve_features(raw: &[RawFeature], warnings: &mut Vec<String>) -> Result<Vec<u32>> {
    let base = raw
        .iter()
        .filter_map(|f| match f {
            RawFeature::Explicit(id) => Some(*id as u64 + 1),
            _ => None,
        })
        .max()
        .unwrap_or(0);
    let value = |f: &RawFeature| -> Option<u64> {
        match f {
            RawFeature::Explicit(id) => Some(*id as u64),
            RawFeature::Node(node) => Some(base + *node as u64),
            RawFeature::Null => None,
        }
    };
    let max = raw.iter().filter_map(value).max().unwrap_or(0);
    // Keep the largest ID below 2^24 so a per-primitive null value (max + 1) is still exact.
    if max < MAX_FLOAT_FEATURE_ID {
        return Ok(raw.iter().map(|f| value(f).map_or(NULL_FEATURE, |v| v as u32)).collect());
    }
    let unique: BTreeSet<u64> = raw.iter().filter_map(value).collect();
    if unique.len() as u64 > MAX_FLOAT_FEATURE_ID {
        return Err(OptimizerError::TooLarge(format!(
            "{} distinct feature IDs exceed the {MAX_FLOAT_FEATURE_ID} a glTF FLOAT feature ID attribute can hold",
            unique.len()
        )));
    }
    let rank: HashMap<u64, u32> = unique.iter().enumerate().map(|(i, &v)| (v, i as u32)).collect();
    warnings.push(format!(
        "feature IDs up to {max} exceed 2^24 and were densely renumbered 0..{} (order preserved)",
        unique.len() - 1
    ));
    Ok(raw.iter().map(|f| value(f).map_or(NULL_FEATURE, |v| rank[&v])).collect())
}

/// Parses a GLB, rejects Draco/Meshopt/skinned inputs and bakes every node transform in `f64`.
pub fn load_model(bytes: &[u8]) -> Result<Model> {
    let (json, bin) = parse_glb(bytes)?;
    let mut extensions = BTreeSet::new();
    for key in ["extensionsUsed", "extensionsRequired"] {
        for name in json[key].as_array().into_iter().flatten().filter_map(Value::as_str) {
            extensions.insert(name.to_string());
        }
    }
    for compressed in ["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_meshopt_compression"] {
        if extensions.contains(compressed) {
            return Err(unsupported(format!("{compressed} GLB input (decompress it before optimizing)")));
        }
    }
    let skinned = json["skins"].as_array().is_some_and(|s| !s.is_empty())
        || json["nodes"].as_array().into_iter().flatten().any(|n| n.get("skin").is_some())
        || json["meshes"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|m| m["primitives"].as_array().into_iter().flatten().any(|p| p["attributes"].get("JOINTS_0").is_some()));
    if skinned {
        return Err(unsupported("skinned GLB input"));
    }
    let nodes = json["nodes"].as_array().cloned().unwrap_or_default();
    let scene = index(&json["scene"]).unwrap_or(0);
    let roots: Vec<usize> = match json["scenes"].get(scene).and_then(|s| s["nodes"].as_array()) {
        Some(list) => list.iter().filter_map(index).collect(),
        None => {
            let children: BTreeSet<usize> =
                nodes.iter().flat_map(|n| n["children"].as_array().into_iter().flatten().filter_map(index)).collect();
            (0..nodes.len()).filter(|i| !children.contains(i)).collect()
        }
    };
    let mut model = Model { json: json.clone(), bin, soup: Soup::default(), warnings: Vec::new() };
    let mut raw_features = Vec::new();
    let mut stack: Vec<(usize, Mat4, usize)> = roots.into_iter().rev().map(|n| (n, IDENTITY, 0)).collect();
    let mut visited = HashSet::new();
    while let Some((node_index, parent, depth)) = stack.pop() {
        let node = nodes.get(node_index).ok_or_else(|| bad(format!("missing node {node_index}")))?;
        if depth > 256 || !visited.insert(node_index) {
            return Err(bad("cyclic or too deep glTF node hierarchy"));
        }
        let world = multiply(&parent, &local_matrix(node)?);
        if let Some(mesh) = index(&node["mesh"]) {
            bake_mesh(&mut model, &mut raw_features, mesh, &world, node_index as u32)?;
        }
        for child in node["children"].as_array().into_iter().flatten().rev().filter_map(index) {
            stack.push((child, world, depth + 1));
        }
    }
    if model.soup.triangles.is_empty() {
        return Err(bad("the GLB contains no triangles"));
    }
    model.soup.feature = resolve_features(&raw_features, &mut model.warnings)?;
    Ok(model)
}

/// Where a primitive's feature IDs come from.
enum FeatureSource {
    /// Per-vertex values of a feature ID attribute (`_FEATURE_ID_n` or `_BATCHID`).
    Attribute(Vec<Vec<f64>>),
    /// `EXT_mesh_features` without `attribute` or `texture`: the vertex index is the ID.
    Implicit,
    /// No feature IDs: one synthesized ID per glTF node.
    Node,
}

fn bake_mesh(model: &mut Model, raw_features: &mut Vec<RawFeature>, mesh: usize, world: &Mat4, node_index: u32) -> Result<()> {
    let json = &model.json;
    let primitives = json["meshes"][mesh]["primitives"].as_array().cloned().unwrap_or_default();
    let flip = determinant3(world) < 0.0;
    let normal_m = normal_matrix(world);
    for primitive in primitives {
        let mode = primitive["mode"].as_u64().unwrap_or(4);
        let attributes = &primitive["attributes"];
        let Some(position) = index(&attributes["POSITION"]) else {
            model.warnings.push(format!("mesh {mesh}: primitive without POSITION skipped"));
            continue;
        };
        if !(4..=6).contains(&mode) {
            model.warnings.push(format!("mesh {mesh}: non-triangle primitive (mode {mode}) skipped"));
            continue;
        }
        let positions = read_accessor(json, &model.bin, position)?;
        let read = |name: &str| -> Result<Option<Vec<Vec<f64>>>> {
            index(&attributes[name]).map(|a| read_accessor(json, &model.bin, a)).transpose()
        };
        let normals = read("NORMAL")?;
        let uvs = read("TEXCOORD_0")?;
        let colors = read("COLOR_0")?;
        let (features, null_id) = match primitive["extensions"]["EXT_mesh_features"]["featureIds"].get(0) {
            Some(ids) => {
                let null_id = ids["nullFeatureId"].as_u64();
                if let Some(attribute) = ids["attribute"].as_u64() {
                    let name = format!("_FEATURE_ID_{attribute}");
                    let rows = read(&name)?.ok_or_else(|| bad(format!("mesh {mesh}: missing feature ID attribute {name}")))?;
                    (FeatureSource::Attribute(rows), null_id)
                } else if ids.get("texture").is_some() {
                    model.warnings.push(format!("mesh {mesh}: feature ID textures are not supported; node IDs synthesized"));
                    (FeatureSource::Node, None)
                } else {
                    (FeatureSource::Implicit, null_id)
                }
            }
            None => match (read("_BATCHID")?, read("_FEATURE_ID_0")?) {
                (Some(rows), _) | (None, Some(rows)) => (FeatureSource::Attribute(rows), None),
                (None, None) => (FeatureSource::Node, None),
            },
        };
        if let FeatureSource::Attribute(rows) = &features
            && rows.len() < positions.len()
        {
            return Err(bad(format!("mesh {mesh}: the feature ID attribute is shorter than POSITION")));
        }
        let indices: Vec<u32> = match index(&primitive["indices"]) {
            Some(a) => read_accessor(json, &model.bin, a)?.iter().map(|row| row[0] as u32).collect(),
            None => (0..positions.len() as u32).collect(),
        };
        let triangles = triangulate(&indices, mode).unwrap_or_default();
        let material = index(&primitive["material"]);
        let key = GroupKey { material, normal: normals.is_some(), uv: uvs.is_some(), color: colors.is_some() };
        let soup = &mut model.soup;
        let group = soup.group(key);
        let base = soup.position.len() as u32;
        for (i, p) in positions.iter().enumerate() {
            if p.len() < 3 || !p.iter().all(|v| v.is_finite()) {
                return Err(bad(format!("mesh {mesh}: invalid position")));
            }
            soup.position.push(transform_point(world, [p[0], p[1], p[2]]));
            let n = normals.as_ref().and_then(|n| n.get(i)).map(|n| {
                let v = [n[0], n[1], n[2]];
                let t: [f64; 3] = std::array::from_fn(|r| (0..3).map(|c| normal_m[r * 3 + c] * v[c]).sum());
                let u = normalize(t).unwrap_or([0.0, 1.0, 0.0]);
                [u[0] as f32, u[1] as f32, u[2] as f32]
            });
            soup.normal.push(n.unwrap_or([0.0, 1.0, 0.0]));
            soup.uv.push(uvs.as_ref().and_then(|u| u.get(i)).map(|u| [u[0] as f32, u[1] as f32]).unwrap_or([0.0; 2]));
            soup.color.push(
                colors
                    .as_ref()
                    .and_then(|c| c.get(i))
                    .map(|c| [c[0] as f32, c[1] as f32, c[2] as f32, c.get(3).copied().unwrap_or(1.0) as f32])
                    .unwrap_or([1.0; 4]),
            );
            let fid = match &features {
                FeatureSource::Attribute(rows) => Some(rows[i][0]),
                FeatureSource::Implicit => Some(i as f64),
                FeatureSource::Node => None,
            };
            raw_features.push(match fid {
                None => RawFeature::Node(node_index),
                Some(v) if v.is_finite() && v >= 0.0 && v.fract() == 0.0 && v < NULL_FEATURE as f64 => {
                    if null_id == Some(v as u64) { RawFeature::Null } else { RawFeature::Explicit(v as u32) }
                }
                Some(v) => return Err(bad(format!("mesh {mesh}: invalid feature ID {v}"))),
            });
        }
        for t in triangles {
            if t.iter().any(|&v| v as usize >= positions.len()) {
                return Err(bad(format!("mesh {mesh}: index out of range")));
            }
            if t[0] == t[1] || t[1] == t[2] || t[0] == t[2] {
                continue;
            }
            let t = [base + t[0], base + t[1], base + t[2]];
            soup.triangles.push((if flip { [t[0], t[2], t[1]] } else { t }, group));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// HLOD tree
// ---------------------------------------------------------------------------------------------

/// Tunables for the tiles pipeline.
#[derive(Clone, Debug)]
pub struct TilesOptions {
    /// Leaves hold at most this many triangles.
    pub max_triangles: usize,
    /// Vertex clustering grid cells along the longest edge of a parent tile.
    pub simplify_grid: u32,
    /// Split the tree into external `sub_*.json` tilesets.
    pub nested: bool,
    /// Tree levels per external tileset when `nested` (at least 4).
    pub nested_levels: usize,
}

impl Default for TilesOptions {
    fn default() -> Self {
        Self { max_triangles: 32_768, simplify_grid: 48, nested: false, nested_levels: 4 }
    }
}

/// One tile of the HLOD tree.
#[derive(Clone, Debug)]
pub struct Tile {
    pub depth: usize,
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub children: Vec<usize>,
    /// Source triangles (leaves only).
    pub triangles: Vec<u32>,
    pub geometric_error: f64,
}

fn tri_bounds(soup: &Soup, tris: &[u32]) -> ([f64; 3], [f64; 3]) {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for &t in tris {
        for &v in &soup.triangles[t as usize].0 {
            let p = soup.position[v as usize];
            for c in 0..3 {
                min[c] = min[c].min(p[c]);
                max[c] = max[c].max(p[c]);
            }
        }
    }
    (min, max)
}

fn build_tree(soup: &Soup, options: &TilesOptions, ctx: &OptimizeContext) -> Result<Vec<Tile>> {
    let mut tiles = Vec::new();
    let all: Vec<u32> = (0..soup.triangles.len() as u32).collect();
    split(soup, options, ctx, &mut tiles, all, 0)?;
    Ok(tiles)
}

fn split(
    soup: &Soup,
    options: &TilesOptions,
    ctx: &OptimizeContext,
    tiles: &mut Vec<Tile>,
    mut tris: Vec<u32>,
    depth: usize,
) -> Result<usize> {
    ctx.cancel.check()?;
    let (min, max) = tri_bounds(soup, &tris);
    let id = tiles.len();
    tiles.push(Tile { depth, min, max, children: Vec::new(), triangles: Vec::new(), geometric_error: 0.0 });
    if tris.len() <= options.max_triangles.max(1) || depth + 1 >= MAX_TILE_DEPTH {
        tiles[id].triangles = tris;
        return Ok(id);
    }
    let extent: [f64; 3] = std::array::from_fn(|c| max[c] - min[c]);
    let mid: [f64; 3] = std::array::from_fn(|c| (min[c] + max[c]) / 2.0);
    // Y is up: flat inputs (cities, terrain) split as a quadtree in X/Z.
    let quad = extent[1] < 0.25 * extent[0].max(extent[2]);
    let mut groups: [Vec<u32>; 8] = Default::default();
    for &t in &tris {
        let c = soup.centroid(t as usize);
        let o = usize::from(c[0] >= mid[0]) | usize::from(!quad && c[1] >= mid[1]) << 1 | usize::from(c[2] >= mid[2]) << 2;
        groups[o].push(t);
    }
    let mut groups: Vec<Vec<u32>> = groups.into_iter().filter(|g| !g.is_empty()).collect();
    if groups.len() < 2 {
        let axis = (0..3).max_by(|&a, &b| extent[a].total_cmp(&extent[b]).then(b.cmp(&a))).unwrap_or(0);
        tris.sort_by(|&a, &b| soup.centroid(a as usize)[axis].total_cmp(&soup.centroid(b as usize)[axis]).then(a.cmp(&b)));
        let upper = tris.split_off(tris.len() / 2);
        groups = vec![tris, upper];
    }
    let mut children = Vec::with_capacity(groups.len());
    for group in groups {
        children.push(split(soup, options, ctx, tiles, group, depth + 1)?);
    }
    tiles[id].children = children;
    Ok(id)
}

fn subtree_triangles(tiles: &[Tile], id: usize, out: &mut Vec<u32>) {
    out.extend_from_slice(&tiles[id].triangles);
    for &child in &tiles[id].children {
        subtree_triangles(tiles, child, out);
    }
}

// ---------------------------------------------------------------------------------------------
// Vertex clustering simplification
// ---------------------------------------------------------------------------------------------

/// Simplified (or copied) tile geometry, in the same layout as [`Soup`].
#[derive(Default)]
pub struct TileMesh {
    pub position: Vec<[f64; 3]>,
    pub normal: Vec<[f32; 3]>,
    pub uv: Vec<[f32; 2]>,
    pub color: Vec<[f32; 4]>,
    pub feature: Vec<u32>,
    pub triangles: Vec<([u32; 3], u32)>,
}

/// Vertex clustering keyed by `(grid cell, material group, feature id)`: attributes are averaged
/// per cluster and degenerate, folded-over (orientation flipped) or duplicate triangles are removed.
pub fn cluster(soup: &Soup, tris: &[u32], origin: [f64; 3], cell: f64) -> TileMesh {
    #[derive(Default, Clone)]
    struct Acc {
        p: [f64; 3],
        n: [f64; 3],
        uv: [f64; 2],
        c: [f64; 4],
        count: f64,
    }
    let mut ids: HashMap<([i64; 3], u32, u32), u32> = HashMap::new();
    let mut acc: Vec<Acc> = Vec::new();
    let mut features = Vec::new();
    let mut out = TileMesh::default();
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for &t in tris {
        let (corners, group) = soup.triangles[t as usize];
        let mapped = corners.map(|v| {
            let v = v as usize;
            let p = soup.position[v];
            let key = (std::array::from_fn(|c| ((p[c] - origin[c]) / cell).floor() as i64), group, soup.feature[v]);
            let id = *ids.entry(key).or_insert_with(|| {
                acc.push(Acc::default());
                features.push(soup.feature[v]);
                (acc.len() - 1) as u32
            });
            let a = &mut acc[id as usize];
            for (c, value) in p.iter().enumerate() {
                a.p[c] += value;
                a.n[c] += soup.normal[v][c] as f64;
            }
            for c in 0..2 {
                a.uv[c] += soup.uv[v][c] as f64;
            }
            for c in 0..4 {
                a.c[c] += soup.color[v][c] as f64;
            }
            a.count += 1.0;
            id
        });
        if mapped[0] == mapped[1] || mapped[1] == mapped[2] || mapped[0] == mapped[2] {
            continue;
        }
        let source = corners.map(|v| soup.position[v as usize]);
        candidates.push((mapped, group, face_normal(&source)));
    }
    let centers: Vec<[f64; 3]> = acc.iter().map(|a| a.p.map(|v| v / a.count.max(1.0))).collect();
    for (mapped, group, original) in candidates {
        // Reject fold-overs: the clustered face must keep the source orientation.
        let moved = face_normal(&mapped.map(|v| centers[v as usize]));
        if moved.iter().zip(&original).map(|(a, b)| a * b).sum::<f64>() <= 0.0 {
            continue;
        }
        // Canonical rotation (orientation preserved) for duplicate removal.
        let r = (0..3).min_by_key(|&i| mapped[i]).unwrap_or(0);
        let canonical = [mapped[r], mapped[(r + 1) % 3], mapped[(r + 2) % 3]];
        if seen.insert(canonical) {
            out.triangles.push((canonical, group));
        }
    }
    for (a, feature) in acc.iter().zip(features) {
        let k = a.count.max(1.0);
        out.position.push(a.p.map(|v| v / k));
        let n = normalize(a.n).unwrap_or([0.0, 1.0, 0.0]);
        out.normal.push(n.map(|v| v as f32));
        out.uv.push(a.uv.map(|v| (v / k) as f32));
        out.color.push(a.c.map(|v| (v / k) as f32));
        out.feature.push(feature);
    }
    out
}

fn face_normal(t: &[[f64; 3]; 3]) -> [f64; 3] {
    let a: [f64; 3] = std::array::from_fn(|c| t[1][c] - t[0][c]);
    let b: [f64; 3] = std::array::from_fn(|c| t[2][c] - t[0][c]);
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn copy_mesh(soup: &Soup, tris: &[u32]) -> TileMesh {
    let mut map: HashMap<u32, u32> = HashMap::new();
    let mut out = TileMesh::default();
    for &t in tris {
        let (corners, group) = soup.triangles[t as usize];
        let mapped = corners.map(|v| {
            *map.entry(v).or_insert_with(|| {
                let i = v as usize;
                out.position.push(soup.position[i]);
                out.normal.push(soup.normal[i]);
                out.uv.push(soup.uv[i]);
                out.color.push(soup.color[i]);
                out.feature.push(soup.feature[i]);
                (out.position.len() - 1) as u32
            })
        });
        out.triangles.push((mapped, group));
    }
    out
}

// ---------------------------------------------------------------------------------------------
// GLB tile writer
// ---------------------------------------------------------------------------------------------

struct BinWriter {
    bin: Vec<u8>,
    views: Vec<Value>,
    accessors: Vec<Value>,
}

impl BinWriter {
    fn view(&mut self, bytes: &[u8], target: Option<u32>, stride: Option<usize>) -> usize {
        while !self.bin.len().is_multiple_of(4) {
            self.bin.push(0);
        }
        let mut view = json!({ "buffer": 0, "byteOffset": self.bin.len(), "byteLength": bytes.len() });
        if let Some(stride) = stride {
            view["byteStride"] = json!(stride);
        }
        if let Some(target) = target {
            view["target"] = json!(target);
        }
        self.bin.extend_from_slice(bytes);
        self.views.push(view);
        self.views.len() - 1
    }

    fn accessor(
        &mut self,
        bytes: &[u8],
        component: u32,
        kind: &str,
        count: usize,
        target: Option<u32>,
        bounds: Option<(Vec<f64>, Vec<f64>)>,
    ) -> usize {
        self.accessor_strided(bytes, component, kind, count, target, bounds, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn accessor_strided(
        &mut self,
        bytes: &[u8],
        component: u32,
        kind: &str,
        count: usize,
        target: Option<u32>,
        bounds: Option<(Vec<f64>, Vec<f64>)>,
        stride: Option<usize>,
    ) -> usize {
        let view = self.view(bytes, target, stride);
        let mut accessor = json!({ "bufferView": view, "componentType": component, "count": count, "type": kind });
        if let Some((min, max)) = bounds {
            accessor["min"] = json!(min);
            accessor["max"] = json!(max);
        }
        self.accessors.push(accessor);
        self.accessors.len() - 1
    }
}

fn collect_extensions(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if key == "extensions"
                    && let Value::Object(ext) = child
                {
                    out.extend(ext.keys().cloned());
                }
                collect_extensions(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| collect_extensions(item, out)),
        _ => {}
    }
}

/// Unique source images written once to `tiles/textures/<n>.<ext>`.
pub struct SharedImages {
    /// Source image index -> `(relative uri from a tile GLB, mime type)`.
    by_source: BTreeMap<usize, (String, String)>,
    /// `(output path, bytes)` of every unique image.
    pub files: Vec<(String, Vec<u8>)>,
}

fn image_extension(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/ktx2" => "ktx2",
        _ => "bin",
    }
}

/// Decodes standard (padded or unpadded) base64.
fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        } as u32)
    };
    let digits: Vec<u8> = text.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
    let digits = digits.strip_suffix(b"==").or_else(|| digits.strip_suffix(b"=")).unwrap_or(&digits);
    let mut out = Vec::with_capacity(digits.len() * 3 / 4);
    for group in digits.chunks(4) {
        if group.len() == 1 {
            return None;
        }
        let mut bits = 0u32;
        for (k, &c) in group.iter().enumerate() {
            bits |= value(c)? << (18 - 6 * k);
        }
        let bytes = bits.to_be_bytes();
        out.extend_from_slice(&bytes[1..group.len()]);
    }
    Some(out)
}

/// Collects the texture indices referenced under `*Texture` keys of a material.
fn texture_refs(value: &Value, out: &mut BTreeSet<usize>) {
    if let Value::Object(map) = value {
        for (key, child) in map {
            if key.ends_with("Texture")
                && let Some(texture) = index(&child["index"])
            {
                out.insert(texture);
            }
            texture_refs(child, out);
        }
    }
}

impl SharedImages {
    /// Extracts every image used by a material of the baked soup and deduplicates identical bytes.
    pub fn collect(model: &Model) -> Result<SharedImages> {
        let json = &model.json;
        let mut textures = BTreeSet::new();
        for material in model.soup.groups.iter().filter_map(|g| g.material).collect::<BTreeSet<_>>() {
            let value = json["materials"].get(material).ok_or_else(|| bad(format!("missing material {material}")))?;
            texture_refs(value, &mut textures);
        }
        let mut images = BTreeSet::new();
        for texture in textures {
            let value = json["textures"].get(texture).ok_or_else(|| bad(format!("missing texture {texture}")))?;
            images.extend(index(&value["source"]));
            for ext in value["extensions"].as_object().into_iter().flat_map(|m| m.values()) {
                images.extend(index(&ext["source"]));
            }
        }
        let mut shared = SharedImages { by_source: BTreeMap::new(), files: Vec::new() };
        let mut seen: HashMap<(u32, usize, String), Vec<usize>> = HashMap::new();
        for source in images {
            let image = json["images"].get(source).ok_or_else(|| bad(format!("missing image {source}")))?;
            let (bytes, mime) = if let Some(view) = index(&image["bufferView"]) {
                let v = json["bufferViews"].get(view).ok_or_else(|| bad("missing image bufferView"))?;
                let start = index(&v["byteOffset"]).unwrap_or(0);
                let len = index(&v["byteLength"]).unwrap_or(0);
                let bytes = model.bin.get(start..start + len).ok_or_else(|| bad("image exceeds the BIN chunk"))?;
                (bytes.to_vec(), image["mimeType"].as_str().unwrap_or("image/png").to_string())
            } else if let Some(uri) = image["uri"].as_str().and_then(|u| u.strip_prefix("data:")) {
                let (header, payload) = uri.split_once(',').ok_or_else(|| bad("malformed image data URI"))?;
                let mime = header.split(';').next().filter(|m| !m.is_empty());
                if !header.ends_with(";base64") {
                    return Err(unsupported("non-base64 image data URIs"));
                }
                let bytes = decode_base64(payload).ok_or_else(|| bad("invalid base64 image data URI"))?;
                let mime = image["mimeType"].as_str().or(mime).unwrap_or("image/png").to_string();
                (bytes, mime)
            } else {
                return Err(unsupported("external image URIs (embed images in the GLB)"));
            };
            let key = (crc32fast::hash(&bytes), bytes.len(), mime.clone());
            let candidates = seen.entry(key).or_default();
            let existing = candidates.iter().copied().find(|&n| shared.files[n].1 == bytes);
            let n = match existing {
                Some(n) => n,
                None => {
                    let n = shared.files.len();
                    let name = format!("{TEXTURE_DIR}/{n}.{}", image_extension(&mime));
                    shared.files.push((format!("{TILE_DIR}/{name}"), bytes));
                    candidates.push(n);
                    n
                }
            };
            let uri = format!("{TEXTURE_DIR}/{n}.{}", image_extension(&mime));
            shared.by_source.insert(source, (uri, mime));
        }
        Ok(shared)
    }
}

/// Copies materials, textures and samplers used by a tile into its GLB; images become
/// references to the shared `textures/<n>.<ext>` files.
struct MaterialCopier<'a> {
    model: &'a Model,
    shared: &'a SharedImages,
    materials: BTreeMap<usize, usize>,
    textures: BTreeMap<usize, usize>,
    images: BTreeMap<usize, usize>,
    samplers: BTreeMap<usize, usize>,
    out_materials: Vec<Value>,
    out_textures: Vec<Value>,
    out_images: Vec<Value>,
    out_samplers: Vec<Value>,
}

impl<'a> MaterialCopier<'a> {
    fn new(model: &'a Model, shared: &'a SharedImages) -> Self {
        Self {
            model,
            shared,
            materials: BTreeMap::new(),
            textures: BTreeMap::new(),
            images: BTreeMap::new(),
            samplers: BTreeMap::new(),
            out_materials: Vec::new(),
            out_textures: Vec::new(),
            out_images: Vec::new(),
            out_samplers: Vec::new(),
        }
    }

    fn material(&mut self, source: usize) -> Result<usize> {
        if let Some(&id) = self.materials.get(&source) {
            return Ok(id);
        }
        let mut material =
            self.model.json["materials"].get(source).cloned().ok_or_else(|| bad(format!("missing material {source}")))?;
        self.remap_textures(&mut material)?;
        self.out_materials.push(material);
        let id = self.out_materials.len() - 1;
        self.materials.insert(source, id);
        Ok(id)
    }

    /// Remaps every `{ "index": n }` texture info found under a `*Texture` key.
    fn remap_textures(&mut self, value: &mut Value) -> Result<()> {
        if let Value::Object(map) = value {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                let Some(child) = map.get_mut(&key) else { continue };
                if key.ends_with("Texture")
                    && let Some(source) = index(&child["index"])
                {
                    let id = self.texture(source)?;
                    child["index"] = json!(id);
                }
                self.remap_textures(child)?;
            }
        }
        Ok(())
    }

    fn texture(&mut self, source: usize) -> Result<usize> {
        if let Some(&id) = self.textures.get(&source) {
            return Ok(id);
        }
        let mut texture =
            self.model.json["textures"].get(source).cloned().ok_or_else(|| bad(format!("missing texture {source}")))?;
        if let Some(sampler) = index(&texture["sampler"]) {
            let id = match self.samplers.get(&sampler) {
                Some(&id) => id,
                None => {
                    self.out_samplers.push(self.model.json["samplers"].get(sampler).cloned().unwrap_or_else(|| json!({})));
                    let id = self.out_samplers.len() - 1;
                    self.samplers.insert(sampler, id);
                    id
                }
            };
            texture["sampler"] = json!(id);
        }
        if let Some(image) = index(&texture["source"]) {
            texture["source"] = json!(self.image(image)?);
        }
        if let Some(Value::Object(extensions)) = texture.get_mut("extensions") {
            for (_, ext) in extensions.iter_mut() {
                if let Some(image) = index(&ext["source"]) {
                    ext["source"] = json!(self.image(image)?);
                }
            }
        }
        self.out_textures.push(texture);
        let id = self.out_textures.len() - 1;
        self.textures.insert(source, id);
        Ok(id)
    }

    fn image(&mut self, source: usize) -> Result<usize> {
        if let Some(&id) = self.images.get(&source) {
            return Ok(id);
        }
        let image = self.model.json["images"].get(source).ok_or_else(|| bad(format!("missing image {source}")))?;
        let (uri, mime) = self.shared.by_source.get(&source).ok_or_else(|| bad(format!("image {source} was not collected")))?;
        let mut out = json!({ "uri": uri, "mimeType": mime });
        if let Some(name) = image.get("name") {
            out["name"] = name.clone();
        }
        self.out_images.push(out);
        let id = self.out_images.len() - 1;
        self.images.insert(source, id);
        Ok(id)
    }
}

fn f32_bytes<const N: usize>(values: impl Iterator<Item = [f32; N]>) -> Vec<u8> {
    values.flat_map(|v| v.into_iter().flat_map(f32::to_le_bytes)).collect()
}

/// Writes `_FEATURE_ID_0` (glTF-valid: never `UNSIGNED_INT`) and returns `(accessor, featureIds entry)`.
fn feature_accessor(bin: &mut BinWriter, features: &[u32]) -> Result<(usize, Value)> {
    let non_null: BTreeSet<u32> = features.iter().copied().filter(|&f| f != NULL_FEATURE).collect();
    let null_out = features.contains(&NULL_FEATURE).then(|| non_null.last().map_or(0, |&m| m as u64 + 1));
    let values: Vec<u64> = features.iter().map(|&f| if f == NULL_FEATURE { null_out.unwrap_or(0) } else { f as u64 }).collect();
    let max = values.iter().copied().max().unwrap_or(0);
    let count = values.len();
    let accessor = if max <= u16::MAX as u64 {
        // UNSIGNED_SHORT padded to a 4-byte stride (glTF vertex attribute alignment).
        let bytes: Vec<u8> = values.iter().flat_map(|&v| [(v as u16).to_le_bytes(), [0, 0]].concat()).collect();
        bin.accessor_strided(&bytes, 5123, "SCALAR", count, Some(34962), None, Some(4))
    } else if max <= MAX_FLOAT_FEATURE_ID {
        bin.accessor(&f32_bytes(values.iter().map(|&v| [v as f32])), 5126, "SCALAR", count, Some(34962), None)
    } else {
        return Err(OptimizerError::TooLarge(format!("feature ID {max} exceeds {MAX_FLOAT_FEATURE_ID}")));
    };
    // featureCount counts distinct non-null IDs (the schema minimum is 1).
    let mut entry = json!({ "attribute": 0, "featureCount": non_null.len().max(1) });
    if let Some(null_value) = null_out {
        entry["nullFeatureId"] = json!(null_value);
    }
    Ok((accessor, entry))
}

/// Encodes one tile as a Y-up GLB with its RTC centre on the root node translation; images
/// reference the shared texture files.
pub fn encode_tile(model: &Model, shared: &SharedImages, mesh: &TileMesh) -> Result<(Vec<u8>, [f64; 3])> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for (corners, _) in &mesh.triangles {
        for &v in corners {
            for c in 0..3 {
                min[c] = min[c].min(mesh.position[v as usize][c]);
                max[c] = max[c].max(mesh.position[v as usize][c]);
            }
        }
    }
    let center: [f64; 3] = std::array::from_fn(|c| (min[c] + max[c]) / 2.0);
    let mut bin = BinWriter { bin: Vec::new(), views: Vec::new(), accessors: Vec::new() };
    let mut copier = MaterialCopier::new(model, shared);
    let mut by_group: BTreeMap<u32, Vec<[u32; 3]>> = BTreeMap::new();
    for &(corners, group) in &mesh.triangles {
        by_group.entry(group).or_default().push(corners);
    }
    let mut primitives = Vec::new();
    for (group, triangles) in by_group {
        let key = model.soup.groups[group as usize];
        let mut remap: HashMap<u32, u32> = HashMap::new();
        let mut order: Vec<u32> = Vec::new();
        let local: Vec<u32> = triangles
            .iter()
            .flatten()
            .map(|&v| {
                *remap.entry(v).or_insert_with(|| {
                    order.push(v);
                    (order.len() - 1) as u32
                })
            })
            .collect();
        let count = order.len();
        let positions: Vec<[f32; 3]> =
            order.iter().map(|&v| std::array::from_fn(|c| (mesh.position[v as usize][c] - center[c]) as f32)).collect();
        let mut pmin = vec![f64::INFINITY; 3];
        let mut pmax = vec![f64::NEG_INFINITY; 3];
        for p in &positions {
            for c in 0..3 {
                pmin[c] = pmin[c].min(p[c] as f64);
                pmax[c] = pmax[c].max(p[c] as f64);
            }
        }
        let mut attributes = serde_json::Map::new();
        let position = bin.accessor(&f32_bytes(positions.into_iter()), 5126, "VEC3", count, Some(34962), Some((pmin, pmax)));
        attributes.insert("POSITION".into(), json!(position));
        if key.normal {
            let a =
                bin.accessor(&f32_bytes(order.iter().map(|&v| mesh.normal[v as usize])), 5126, "VEC3", count, Some(34962), None);
            attributes.insert("NORMAL".into(), json!(a));
        }
        if key.uv {
            let a = bin.accessor(&f32_bytes(order.iter().map(|&v| mesh.uv[v as usize])), 5126, "VEC2", count, Some(34962), None);
            attributes.insert("TEXCOORD_0".into(), json!(a));
        }
        if key.color {
            let a =
                bin.accessor(&f32_bytes(order.iter().map(|&v| mesh.color[v as usize])), 5126, "VEC4", count, Some(34962), None);
            attributes.insert("COLOR_0".into(), json!(a));
        }
        let features: Vec<u32> = order.iter().map(|&v| mesh.feature[v as usize]).collect();
        let (feature, feature_ids) = feature_accessor(&mut bin, &features)?;
        attributes.insert("_FEATURE_ID_0".into(), json!(feature));
        let indices = if count <= 65_535 {
            let bytes: Vec<u8> = local.iter().flat_map(|&i| (i as u16).to_le_bytes()).collect();
            bin.accessor(&bytes, 5123, "SCALAR", local.len(), Some(34963), None)
        } else {
            let bytes: Vec<u8> = local.iter().flat_map(|&i| i.to_le_bytes()).collect();
            bin.accessor(&bytes, 5125, "SCALAR", local.len(), Some(34963), None)
        };
        let mut primitive = json!({
            "attributes": attributes,
            "indices": indices,
            "mode": 4,
            "extensions": { "EXT_mesh_features": { "featureIds": [feature_ids] } },
        });
        if let Some(material) = key.material {
            primitive["material"] = json!(copier.material(material)?);
        }
        primitives.push(primitive);
    }
    let mut doc = json!({
        "asset": { "version": "2.0", "generator": concat!("webviewer-opt ", env!("CARGO_PKG_VERSION")) },
        "scene": 0,
        "scenes": [{ "nodes": [0] }],
        "nodes": [{ "mesh": 0, "translation": center }],
        "meshes": [{ "primitives": primitives }],
        "accessors": bin.accessors,
        "bufferViews": bin.views,
        "buffers": [{ "byteLength": bin.bin.len().div_ceil(4) * 4 }],
    });
    for (key, values) in [
        ("materials", copier.out_materials),
        ("textures", copier.out_textures),
        ("images", copier.out_images),
        ("samplers", copier.out_samplers),
    ] {
        if !values.is_empty() {
            doc[key] = Value::Array(values);
        }
    }
    let mut used = BTreeSet::new();
    collect_extensions(&doc, &mut used);
    doc["extensionsUsed"] = json!(used);
    Ok((write_glb(&doc, &bin.bin)?, center))
}

// ---------------------------------------------------------------------------------------------
// tileset.json
// ---------------------------------------------------------------------------------------------

/// Z-up `boundingVolume.box` from a Y-up AABB.
pub fn zup_box(min: [f64; 3], max: [f64; 3]) -> [f64; 12] {
    let c: [f64; 3] = std::array::from_fn(|i| (min[i] + max[i]) / 2.0);
    let h: [f64; 3] = std::array::from_fn(|i| ((max[i] - min[i]) / 2.0).max(1e-6));
    [c[0], -c[2], c[1], h[0], 0.0, 0.0, 0.0, h[2], 0.0, 0.0, 0.0, h[1]]
}

struct TilesetWriter<'a> {
    tiles: &'a [Tile],
    content: &'a [Option<String>],
    nested_levels: Option<usize>,
    files: Vec<(String, Value)>,
}

impl TilesetWriter<'_> {
    fn tile_json(&mut self, id: usize, root_depth: usize, count: &mut usize) -> Result<Value> {
        *count += 1;
        if *count > MAX_TILES_PER_FILE {
            return Err(OptimizerError::TooLarge(format!(
                "a tileset file exceeds {MAX_TILES_PER_FILE} tiles; use --nested or raise --max-triangles"
            )));
        }
        let tile = &self.tiles[id];
        let mut value = json!({
            "boundingVolume": { "box": zup_box(tile.min, tile.max) },
            "geometricError": tile.geometric_error,
            "refine": "REPLACE",
        });
        if let Some(uri) = &self.content[id] {
            value["content"] = json!({ "uri": uri });
        }
        let mut children = Vec::new();
        for &child in &tile.children {
            let cut = self.nested_levels.is_some_and(|levels| {
                let rel = self.tiles[child].depth - root_depth;
                rel >= levels && !self.tiles[child].children.is_empty()
            });
            if cut {
                children.push(self.external(child, tile.geometric_error)?);
            } else {
                children.push(self.tile_json(child, root_depth, count)?);
            }
        }
        if !children.is_empty() {
            value["children"] = Value::Array(children);
        }
        Ok(value)
    }

    /// Emits `sub_<id>.json` for `id` and returns the childless reference tile.
    fn external(&mut self, id: usize, parent_error: f64) -> Result<Value> {
        let name = format!("sub_{id}.json");
        let tile = &self.tiles[id];
        let error = (parent_error + tile.geometric_error) / 2.0;
        let mut count = 0;
        let root = self.tile_json(id, tile.depth, &mut count)?;
        let doc = json!({
            "asset": { "version": "1.1", "generator": "webviewer-opt" },
            "geometricError": error,
            "root": root,
        });
        self.files.push((name.clone(), doc));
        Ok(json!({
            "boundingVolume": { "box": zup_box(tile.min, tile.max) },
            "geometricError": error,
            "refine": "REPLACE",
            "content": { "uri": name },
        }))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TilesDetails {
    triangles: usize,
    tiles: usize,
    leaf_tiles: usize,
    tile_files: usize,
    external_tilesets: usize,
    materials: usize,
    texture_files: usize,
    root_center_zup: [f64; 3],
    root_geometric_error: f64,
}

/// In-memory 3D Tiles output.
pub struct TilesOutput {
    pub files: Vec<(String, Vec<u8>)>,
    pub tiles: Vec<Tile>,
    pub warnings: Vec<String>,
    pub triangles: usize,
    pub external: usize,
    /// Unique images written to `tiles/textures/`.
    pub texture_files: usize,
}

/// Builds the tileset and every tile GLB in memory.
pub fn encode_tiles(bytes: &[u8], options: &TilesOptions, ctx: &OptimizeContext) -> Result<TilesOutput> {
    ctx.progress.report(Stage::Read, 0, 1);
    let model = load_model(bytes)?;
    let mut warnings = model.warnings.clone();
    ctx.cancel.check()?;
    let shared = SharedImages::collect(&model)?;
    let mut tiles = build_tree(&model.soup, options, ctx)?;
    ctx.progress.report(Stage::Index, 1, 1);
    // Geometric errors: leaves 0, parents the cluster cell diagonal, strictly decreasing.
    let grid = options.simplify_grid.max(2) as f64;
    for id in (0..tiles.len()).rev() {
        if tiles[id].children.is_empty() {
            tiles[id].geometric_error = 0.0;
            continue;
        }
        let extent = (0..3).map(|c| tiles[id].max[c] - tiles[id].min[c]).fold(0.0f64, f64::max);
        let child_max = tiles[id].children.iter().map(|&c| tiles[c].geometric_error).fold(0.0f64, f64::max);
        let mut error = extent / grid * 3f64.sqrt();
        if error.partial_cmp(&child_max) != Some(std::cmp::Ordering::Greater) {
            error = child_max * 1.5 + f64::EPSILON.max(child_max * 1e-9).max(1e-9);
        }
        tiles[id].geometric_error = error;
    }
    let done = AtomicU64::new(0);
    let total = tiles.len() as u64;
    let encoded: Vec<Result<Option<Vec<u8>>>> = (0..tiles.len())
        .into_par_iter()
        .map(|id| {
            ctx.cancel.check()?;
            let tile = &tiles[id];
            let mesh = if tile.children.is_empty() {
                copy_mesh(&model.soup, &tile.triangles)
            } else {
                let mut tris = Vec::new();
                subtree_triangles(&tiles, id, &mut tris);
                tris.sort_unstable();
                let extent = (0..3).map(|c| tile.max[c] - tile.min[c]).fold(0.0f64, f64::max).max(1e-9);
                let mut cell = extent / grid;
                let mut mesh = cluster(&model.soup, &tris, tile.min, cell);
                for _ in 0..4 {
                    if !mesh.triangles.is_empty() {
                        break;
                    }
                    cell /= 2.0;
                    mesh = cluster(&model.soup, &tris, tile.min, cell);
                }
                mesh
            };
            let glb = if mesh.triangles.is_empty() { None } else { Some(encode_tile(&model, &shared, &mesh)?.0) };
            ctx.progress.report(Stage::Simplify, done.fetch_add(1, Ordering::Relaxed) + 1, total);
            Ok(glb)
        })
        .collect();
    let mut files = Vec::new();
    let mut content = Vec::with_capacity(tiles.len());
    for (id, glb) in encoded.into_iter().enumerate() {
        match glb? {
            Some(bytes) => {
                let name = format!("{TILE_DIR}/{id}.glb");
                files.push((name.clone(), bytes));
                content.push(Some(name));
            }
            None => content.push(None),
        }
    }
    let mut writer = TilesetWriter {
        tiles: &tiles,
        content: &content,
        nested_levels: options.nested.then_some(options.nested_levels.max(4)),
        files: Vec::new(),
    };
    let mut count = 0;
    let root = writer.tile_json(0, 0, &mut count)?;
    let root_error = tiles[0].geometric_error;
    let tileset = json!({
        "asset": { "version": "1.1", "generator": "webviewer-opt" },
        "geometricError": if root_error > 0.0 { root_error * 2.0 } else { 1.0 },
        "root": root,
    });
    let external = writer.files.len();
    let max_external = tiles.iter().map(|t| t.depth / options.nested_levels.max(4)).max().unwrap_or(0);
    if options.nested && max_external > MAX_EXTERNAL_DEPTH {
        return Err(OptimizerError::TooLarge("external tileset nesting exceeds 16".into()));
    }
    let to_bytes = |v: &Value| serde_json::to_vec_pretty(v).map_err(|e| OptimizerError::Encode(e.to_string()));
    let mut out = vec![("tileset.json".to_string(), to_bytes(&tileset)?)];
    for (name, doc) in &writer.files {
        out.push((name.clone(), to_bytes(doc)?));
    }
    let texture_files = shared.files.len();
    out.extend(shared.files);
    out.extend(files);
    let b = zup_box(tiles[0].min, tiles[0].max);
    if (b[0] * b[0] + b[1] * b[1] + b[2] * b[2]).sqrt() > ECEF_THRESHOLD_M {
        warnings.push(
            "the root centre is more than 5000 km from the origin; the viewer will treat the tileset as ECEF and apply an ENU frame"
                .to_string(),
        );
    }
    Ok(TilesOutput { files: out, triangles: model.soup.triangles.len(), tiles, warnings, external, texture_files })
}

/// Converts a GLB into a 3D Tiles 1.1 directory.
pub fn convert(input: &Path, output: &Path, options: &TilesOptions, ctx: &OptimizeContext) -> Result<OptimizeReport> {
    let started = Instant::now();
    crate::atomic::check_overlap(input, output, None)?;
    let partial = PartialDir::new(output, ctx.force)?;
    let bytes = crate::read_input(input)?;
    let result = encode_tiles(&bytes, options, ctx)?;
    let total = result.files.len() as u64;
    for (i, (name, data)) in result.files.iter().enumerate() {
        ctx.cancel.check()?;
        partial.write(name, data)?;
        ctx.progress.report(Stage::Write, i as u64 + 1, total);
    }
    ctx.progress.report(Stage::Finalize, 0, 1);
    ctx.cancel.check()?;
    partial.commit()?;
    ctx.progress.report(Stage::Done, 1, 1);
    let mut report = OptimizeReport::new(Pipeline::Tiles, input, output);
    report.output_bytes = crate::output_size(output);
    report.items = result.triangles as u64;
    report.nodes = result.tiles.len() as u64;
    report.max_depth = result.tiles.iter().map(|t| t.depth as u32).max().unwrap_or(0);
    report.warnings = result.warnings;
    let b = zup_box(result.tiles[0].min, result.tiles[0].max);
    report.details = serde_json::to_value(TilesDetails {
        triangles: result.triangles,
        tiles: result.tiles.len(),
        leaf_tiles: result.tiles.iter().filter(|t| t.children.is_empty()).count(),
        tile_files: result.files.iter().filter(|(n, _)| n.ends_with(".glb")).count(),
        external_tilesets: result.external,
        materials: load_material_count(&bytes),
        texture_files: result.texture_files,
        root_center_zup: [b[0], b[1], b[2]],
        root_geometric_error: result.tiles[0].geometric_error,
    })
    .map_err(|e| OptimizerError::Encode(e.to_string()))?;
    report.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

fn load_material_count(bytes: &[u8]) -> usize {
    parse_glb(bytes).map(|(json, _)| json["materials"].as_array().map_or(0, Vec::len)).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zup_box_maps_yup_axes() {
        let b = zup_box([0.0, 10.0, -4.0], [2.0, 14.0, 0.0]);
        assert_eq!(b, [1.0, 2.0, 12.0, 1.0, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 2.0]);
    }

    #[test]
    fn trs_and_normal_matrix() {
        let node = json!({ "translation": [1.0, 2.0, 3.0], "rotation": [0.0, std::f64::consts::FRAC_1_SQRT_2, 0.0, std::f64::consts::FRAC_1_SQRT_2], "scale": [2.0, 2.0, -2.0] });
        let m = local_matrix(&node).unwrap();
        let p = transform_point(&m, [1.0, 0.0, 0.0]);
        assert!((p[0] - 1.0).abs() < 1e-12 && (p[1] - 2.0).abs() < 1e-12 && (p[2] - 1.0).abs() < 1e-12, "{p:?}");
        assert!(determinant3(&m) < 0.0);
        let n = normal_matrix(&m);
        let t: [f64; 3] = std::array::from_fn(|r| (0..3).map(|c| n[r * 3 + c] * [0.0, 1.0, 0.0][c]).sum());
        let u = normalize(t).unwrap();
        assert!((u[1] - 1.0).abs() < 1e-12, "{u:?}");
    }

    #[test]
    fn synthesized_ids_live_above_explicit_ids_and_nulls_stay_null() {
        let mut warnings = Vec::new();
        let raw = [RawFeature::Explicit(3), RawFeature::Node(0), RawFeature::Null, RawFeature::Explicit(7), RawFeature::Node(2)];
        assert_eq!(resolve_features(&raw, &mut warnings).unwrap(), vec![3, 8, NULL_FEATURE, 7, 10]);
        assert!(warnings.is_empty());
        // Without explicit IDs the node index is the ID.
        assert_eq!(resolve_features(&[RawFeature::Node(4)], &mut warnings).unwrap(), vec![4]);
        // IDs reaching 2^24 are renumbered densely, keeping their order.
        let raw = [RawFeature::Explicit(4_000_000_000), RawFeature::Explicit(5), RawFeature::Null, RawFeature::Node(1)];
        assert_eq!(resolve_features(&raw, &mut warnings).unwrap(), vec![1, 0, NULL_FEATURE, 2]);
        assert_eq!(warnings.len(), 1);
    }

    #[test]
    fn feature_ids_use_valid_component_types() {
        let accessor_of = |features: &[u32]| {
            let mut bin = BinWriter { bin: Vec::new(), views: Vec::new(), accessors: Vec::new() };
            let (a, entry) = feature_accessor(&mut bin, features).unwrap();
            let doc =
                json!({ "accessors": bin.accessors, "bufferViews": bin.views, "buffers": [{ "byteLength": bin.bin.len() }] });
            let values: Vec<f64> = read_accessor(&doc, &bin.bin, a).unwrap().into_iter().map(|r| r[0]).collect();
            (doc["accessors"][a]["componentType"].as_u64().unwrap(), doc["bufferViews"][0].clone(), entry, values)
        };
        let (component, view, entry, values) = accessor_of(&[0, 65_535, 7]);
        assert_eq!(component, 5123);
        assert_eq!(view["byteStride"], 4, "4-byte aligned vertex attribute");
        assert_eq!(values, vec![0.0, 65_535.0, 7.0]);
        assert_eq!(entry, json!({ "attribute": 0, "featureCount": 3 }));
        let (component, _, _, values) = accessor_of(&[65_536, 16_777_215]);
        assert_eq!(component, 5126);
        assert_eq!(values, vec![65_536.0, 16_777_215.0]);
        let (component, _, entry, values) = accessor_of(&[NULL_FEATURE, 4, 4, NULL_FEATURE]);
        assert_eq!(component, 5123);
        assert_eq!(entry, json!({ "attribute": 0, "featureCount": 1, "nullFeatureId": 5 }));
        assert_eq!(values, vec![5.0, 4.0, 4.0, 5.0]);
    }

    #[test]
    fn base64_data_uris_decode() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8").unwrap(), b"hello");
        assert_eq!(decode_base64("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
        assert!(decode_base64("a").is_none());
        assert!(decode_base64("a*bc").is_none());
    }

    #[test]
    fn strips_and_fans_triangulate() {
        assert_eq!(triangulate(&[0, 1, 2, 3], 5).unwrap(), vec![[0, 1, 2], [2, 1, 3]]);
        assert_eq!(triangulate(&[0, 1, 2, 3], 6).unwrap(), vec![[0, 1, 2], [0, 2, 3]]);
        assert!(triangulate(&[0, 1], 1).is_none());
    }
}
