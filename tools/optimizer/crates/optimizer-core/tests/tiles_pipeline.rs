#![cfg(feature = "tiles")]

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use common::scratch;
use optimizer_core::tiles::{self, TilesOptions, encode_tiles, parse_glb, read_accessor, write_glb};
use optimizer_core::{CancelToken, OptimizeContext, OptimizeProgress, OptimizerError, Pipeline, ProgressReporter, Stage};
use serde_json::{Value, json};

const FAKE_PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake-texture-bytes-for-copy-check";

fn ctx() -> OptimizeContext {
    OptimizeContext::new(Pipeline::Tiles)
}

#[derive(Default)]
struct Builder {
    bin: Vec<u8>,
    views: Vec<Value>,
    accessors: Vec<Value>,
}

impl Builder {
    fn add(&mut self, bytes: &[u8], component: u32, kind: &str, count: usize) -> usize {
        while !self.bin.len().is_multiple_of(4) {
            self.bin.push(0);
        }
        self.views.push(json!({ "buffer": 0, "byteOffset": self.bin.len(), "byteLength": bytes.len() }));
        self.bin.extend_from_slice(bytes);
        self.accessors
            .push(json!({ "bufferView": self.views.len() - 1, "componentType": component, "count": count, "type": kind }));
        self.accessors.len() - 1
    }
    fn f32s(&mut self, values: &[f32], kind: &str, width: usize) -> usize {
        let bytes: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
        self.add(&bytes, 5126, kind, values.len() / width)
    }
    fn image(&mut self, bytes: &[u8]) -> usize {
        while !self.bin.len().is_multiple_of(4) {
            self.bin.push(0);
        }
        self.views.push(json!({ "buffer": 0, "byteOffset": self.bin.len(), "byteLength": bytes.len() }));
        self.bin.extend_from_slice(bytes);
        self.views.len() - 1
    }

    /// N x N quad grid in the XZ plane (normal +Y, counter-clockwise seen from +Y).
    fn grid(&mut self, n: usize, batch: bool, color: bool) -> Value {
        let mut pos = Vec::new();
        let mut nrm = Vec::new();
        let mut uv = Vec::new();
        let mut rgba = Vec::new();
        let mut ids = Vec::new();
        for i in 0..=n {
            for j in 0..=n {
                pos.extend([i as f32, 0.0, j as f32]);
                nrm.extend([0.0, 1.0, 0.0]);
                uv.extend([i as f32 / n as f32, j as f32 / n as f32]);
                rgba.extend([0.5, i as f32 / n as f32, 0.25, 1.0]);
                ids.push(((i / 2 + j / 2) % 5) as u16);
            }
        }
        let v = |i: usize, j: usize| (i * (n + 1) + j) as u32;
        let mut idx = Vec::new();
        for i in 0..n {
            for j in 0..n {
                idx.extend([v(i, j), v(i, j + 1), v(i + 1, j), v(i + 1, j), v(i, j + 1), v(i + 1, j + 1)]);
            }
        }
        let count = (n + 1) * (n + 1);
        let mut attributes = json!({
            "POSITION": self.f32s(&pos, "VEC3", 3),
            "NORMAL": self.f32s(&nrm, "VEC3", 3),
            "TEXCOORD_0": self.f32s(&uv, "VEC2", 2),
        });
        if color {
            attributes["COLOR_0"] = json!(self.f32s(&rgba, "VEC4", 4));
        }
        if batch {
            let mut bytes: Vec<u8> = Vec::new();
            for id in &ids {
                bytes.extend(id.to_le_bytes());
                bytes.extend([0, 0]); // 4-byte stride
            }
            let a = self.add(&bytes, 5123, "SCALAR", count);
            let view = self.accessors[a]["bufferView"].as_u64().unwrap() as usize;
            self.views[view]["byteStride"] = json!(4);
            attributes["_BATCHID"] = json!(a);
        }
        let indices = self.add(&idx.iter().flat_map(|i| i.to_le_bytes()).collect::<Vec<_>>(), 5125, "SCALAR", idx.len());
        json!({ "attributes": attributes, "indices": indices })
    }

    fn finish(self, mut doc: Value) -> Vec<u8> {
        doc["asset"] = json!({ "version": "2.0" });
        doc["accessors"] = json!(self.accessors);
        doc["bufferViews"] = json!(self.views);
        doc["buffers"] = json!([{ "byteLength": self.bin.len() }]);
        write_glb(&doc, &self.bin).unwrap()
    }
}

const GRID: usize = 60;

fn city(offset_x: f64) -> Vec<u8> {
    let mut b = Builder::default();
    let mut ground = b.grid(GRID, false, false);
    ground["material"] = json!(0);
    let mut blocks = b.grid(10, true, true);
    blocks["material"] = json!(1);
    let image = b.image(FAKE_PNG);
    let half = (30f64.to_radians() / 2.0).sin();
    let w = (30f64.to_radians() / 2.0).cos();
    b.finish(json!({
        "extensionsUsed": ["KHR_texture_transform", "KHR_materials_unlit"],
        "scene": 0,
        "scenes": [{ "nodes": [0, 1, 2] }],
        "nodes": [
            { "mesh": 0, "translation": [1000.0 + offset_x, 5.0, -2000.0], "rotation": [0.0, half, 0.0, w] },
            { "mesh": 1, "translation": [1030.0 + offset_x, 5.0, -2000.0], "scale": [1.0, 1.0, -1.0] },
            { "translation": [offset_x, 10.0, 0.0], "children": [3] },
            { "mesh": 1, "matrix": [2.0, 0.0, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 0.0, 2.0, 0.0, 1040.0, 0.0, -1990.0, 1.0] },
        ],
        "meshes": [{ "primitives": [ground] }, { "primitives": [blocks] }],
        "materials": [
            {
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 0.5, 0.5, 1.0],
                    "baseColorTexture": { "index": 0, "extensions": { "KHR_texture_transform": { "offset": [0.5, 0.0], "scale": [2.0, 2.0] } } },
                },
                "alphaMode": "MASK",
                "alphaCutoff": 0.3,
            },
            { "pbrMetallicRoughness": { "baseColorFactor": [0.2, 0.3, 0.4, 1.0] }, "extensions": { "KHR_materials_unlit": {} } },
        ],
        "textures": [{ "source": 0, "sampler": 0 }],
        "samplers": [{ "magFilter": 9729, "minFilter": 9987 }],
        "images": [{ "bufferView": image, "mimeType": "image/png" }],
    }))
}

/// (material json, world triangles, per-triangle feature, per-triangle normal).
type Primitive = (Value, Vec<[[f64; 3]; 3]>, Vec<f64>, Vec<[f64; 3]>);

struct TileGeometry {
    /// World (Y-up) triangles per primitive: (material json, vertices, features, normals).
    primitives: Vec<Primitive>,
    index_types: Vec<u64>,
    doc: Value,
    bin: Vec<u8>,
}

fn read_tile(bytes: &[u8]) -> TileGeometry {
    let (doc, bin) = parse_glb(bytes).unwrap();
    assert_eq!(doc["nodes"].as_array().unwrap().len(), 1);
    let t: Vec<f64> = doc["nodes"][0]["translation"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    assert!(doc["nodes"][0].get("matrix").is_none() && doc["nodes"][0].get("rotation").is_none());
    assert!(doc.get("extensionsRequired").is_none());
    let used: Vec<&str> = doc["extensionsUsed"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(used.contains(&"EXT_mesh_features") && !used.contains(&"CESIUM_RTC"));
    let mut primitives = Vec::new();
    let mut index_types = Vec::new();
    for p in doc["meshes"][0]["primitives"].as_array().unwrap() {
        assert_eq!(p["mode"], 4);
        let pos = read_accessor(&doc, &bin, p["attributes"]["POSITION"].as_u64().unwrap() as usize).unwrap();
        let features = read_accessor(&doc, &bin, p["attributes"]["_FEATURE_ID_0"].as_u64().unwrap() as usize).unwrap();
        let normals = p["attributes"]
            .get("NORMAL")
            .map(|n| read_accessor(&doc, &bin, n.as_u64().unwrap() as usize).unwrap())
            .unwrap_or_default();
        let index_accessor = &doc["accessors"][p["indices"].as_u64().unwrap() as usize];
        let component = index_accessor["componentType"].as_u64().unwrap();
        assert_eq!(component == 5123, pos.len() <= 65_535, "u16 indices only when verts <= 65535");
        index_types.push(component);
        let indices = read_accessor(&doc, &bin, p["indices"].as_u64().unwrap() as usize).unwrap();
        let ext = &p["extensions"]["EXT_mesh_features"]["featureIds"][0];
        assert_eq!(ext["attribute"], 0);
        let feature_accessor = &doc["accessors"][p["attributes"]["_FEATURE_ID_0"].as_u64().unwrap() as usize];
        assert!([5123, 5126].contains(&feature_accessor["componentType"].as_u64().unwrap()), "never UNSIGNED_INT");
        let null = ext["nullFeatureId"].as_u64();
        let distinct: BTreeSet<u64> = features.iter().map(|f| f[0] as u64).filter(|&f| Some(f) != null).collect();
        assert_eq!(ext["featureCount"].as_u64().unwrap() as usize, distinct.len().max(1));
        let world = |i: usize| -> [f64; 3] { std::array::from_fn(|c| pos[i][c] + t[c]) };
        let tris = indices
            .chunks_exact(3)
            .map(|t| [world(t[0][0] as usize), world(t[1][0] as usize), world(t[2][0] as usize)])
            .collect();
        let tri_normals: Vec<[f64; 3]> = if normals.is_empty() {
            Vec::new()
        } else {
            indices.chunks_exact(3).map(|t| std::array::from_fn(|c| normals[t[0][0] as usize][c])).collect()
        };
        let tri_features = indices.chunks_exact(3).map(|t| features[t[0][0] as usize][0]).collect();
        let material = p.get("material").map(|m| doc["materials"][m.as_u64().unwrap() as usize].clone()).unwrap_or(Value::Null);
        primitives.push((material, tris, tri_features, tri_normals));
    }
    TileGeometry { primitives, index_types, doc, bin }
}

fn visit<'a>(tile: &'a Value, parent_error: Option<f64>, out: &mut Vec<(&'a Value, Option<f64>)>) {
    out.push((tile, parent_error));
    for child in tile["children"].as_array().into_iter().flatten() {
        visit(child, tile["geometricError"].as_f64(), out);
    }
}

fn face_normal(t: &[[f64; 3]; 3]) -> [f64; 3] {
    let a: [f64; 3] = std::array::from_fn(|c| t[1][c] - t[0][c]);
    let b: [f64; 3] = std::array::from_fn(|c| t[2][c] - t[0][c]);
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

#[test]
fn hlod_tileset_keeps_y_up_geometry_features_materials_and_replace_rules() {
    let input = city(0.0);
    let options = TilesOptions { max_triangles: 900, simplify_grid: 12, ..TilesOptions::default() };
    let out = encode_tiles(&input, &options, &ctx()).unwrap();
    let input_triangles = GRID * GRID * 2 + 2 * 10 * 10 * 2;
    assert_eq!(out.triangles, input_triangles);
    let files: BTreeMap<&str, &Vec<u8>> = out.files.iter().map(|(n, d)| (n.as_str(), d)).collect();
    let tileset: Value = serde_json::from_slice(files["tileset.json"]).unwrap();
    assert_eq!(tileset["asset"]["version"], "1.1");
    assert!(tileset.get("extensionsRequired").is_none());
    assert_eq!(tileset["root"]["refine"], "REPLACE");
    assert!(tileset["root"].get("transform").is_none());
    let mut tiles = Vec::new();
    visit(&tileset["root"], None, &mut tiles);
    assert!(tiles.len() > 5);
    let mut leaf_triangles = Vec::new();
    for (tile, parent_error) in &tiles {
        assert_eq!(tile["refine"], "REPLACE");
        let error = tile["geometricError"].as_f64().unwrap();
        if let Some(parent) = parent_error {
            assert!(error < *parent, "geometricError strictly decreasing");
        }
        let children = tile["children"].as_array().map_or(0, Vec::len);
        assert!(children <= 8);
        let b: Vec<f64> = tile["boundingVolume"]["box"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
        assert_eq!([b[4], b[5], b[6], b[8], b[9], b[10]], [0.0; 6], "axis-aligned Z-up box");
        let Some(uri) = tile["content"]["uri"].as_str() else {
            assert!(children > 0, "no empty leaves");
            continue;
        };
        let geometry = read_tile(files[uri]);
        for (material, tris, features, normals) in &geometry.primitives {
            for tri in tris {
                for p in tri {
                    // Y-up world point -> Z-up (x, -z, y) must lie inside the box.
                    let z_up = [p[0], -p[2], p[1]];
                    let half = [b[3], b[7], b[11]];
                    for c in 0..3 {
                        assert!((z_up[c] - b[c]).abs() <= half[c] + 1e-6, "point outside Z-up box");
                    }
                }
            }
            let textured = material["pbrMetallicRoughness"].get("baseColorTexture").is_some();
            if textured {
                // Explicit _BATCHID values are 0..=4, so synthesized node IDs start at 5 (node 0 -> 5).
                assert!(features.iter().all(|&f| f == 5.0), "synthesized feature id above the explicit range");
                assert_eq!(material["alphaMode"], "MASK");
                assert_eq!(material["alphaCutoff"], 0.3);
                let info = &material["pbrMetallicRoughness"]["baseColorTexture"];
                assert_eq!(info["extensions"]["KHR_texture_transform"]["scale"], json!([2.0, 2.0]));
                let texture = &geometry.doc["textures"][info["index"].as_u64().unwrap() as usize];
                let image = &geometry.doc["images"][texture["source"].as_u64().unwrap() as usize];
                assert_eq!(image["mimeType"], "image/png");
                assert_eq!(image["uri"], "textures/0.png", "shared texture referenced relative to the tile GLB");
                assert!(image.get("bufferView").is_none());
                assert_eq!(files["tiles/textures/0.png"].as_slice(), FAKE_PNG);
                assert!(geometry.doc["samplers"].as_array().is_some());
            } else {
                assert!(material["extensions"].get("KHR_materials_unlit").is_some());
                assert_eq!(material["pbrMetallicRoughness"]["baseColorFactor"], json!([0.2, 0.3, 0.4, 1.0]));
                assert!(features.iter().all(|&f| (0.0..5.0).contains(&f)), "_BATCHID migrated to _FEATURE_ID_0");
            }
            for (tri, n) in tris.iter().zip(normals) {
                let f = face_normal(tri);
                assert!(f[1] > 0.0, "winding faces +Y (flipped for det < 0), leaf={} f={f:?} tri={tri:?}", children == 0);
                assert!(n[1] > 0.99, "normal re-normalized and +Y");
            }
            if children == 0 {
                leaf_triangles.extend(tris.iter().cloned());
            }
        }
        assert!(geometry.index_types.iter().all(|&t| t == 5123));
        let used: Vec<&str> = geometry.doc["extensionsUsed"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        if geometry.primitives.iter().any(|(m, _, _, _)| m["pbrMetallicRoughness"].get("baseColorTexture").is_some()) {
            assert!(used.contains(&"KHR_texture_transform"));
        }
    }
    // Leaves partition the input triangles exactly once, at baked world positions.
    assert_eq!(leaf_triangles.len(), input_triangles);
    let key = |p: &[f64; 3]| p.map(|v| (v * 1e4).round() as i64);
    let corners: BTreeSet<[i64; 3]> = leaf_triangles.iter().flatten().map(key).collect();
    let (s, c) = (30f64.to_radians().sin(), 30f64.to_radians().cos());
    let n = GRID as f64;
    for expected in [
        [1000.0, 5.0, -2000.0],                 // node 0 origin
        [1000.0 + n * c, 5.0, -2000.0 - n * s], // node 0 (N,0,0) rotated 30 deg about +Y
        [1000.0 + n * s, 5.0, -2000.0 + n * c], // node 0 (0,0,N)
        [1030.0, 5.0, -2010.0],                 // node 1 (0,0,10) mirrored in Z
        [1040.0 + 20.0, 10.0, -1990.0 + 20.0],  // node 3 (10,0,10) scaled 2, parent +10 Y
    ] {
        assert!(corners.contains(&key(&expected)), "missing baked vertex {expected:?}");
    }
    // Internal tiles are simplified (fewer triangles than their subtree) but keep materials.
    let root = read_tile(files[tileset["root"]["content"]["uri"].as_str().unwrap()]);
    let root_triangles: usize = root.primitives.iter().map(|p| p.1.len()).sum();
    assert!(root_triangles > 0 && root_triangles < input_triangles / 2, "{root_triangles}");
    assert_eq!(root.primitives.len(), 2, "both materials survive simplification");
    let again = encode_tiles(&input, &options, &ctx()).unwrap();
    assert!(again.files == out.files, "deterministic output");
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn shared_textures_are_written_once_and_never_embedded_in_tiles() {
    let input = city(0.0);
    let options = TilesOptions { max_triangles: 300, simplify_grid: 12, ..TilesOptions::default() };
    let out = encode_tiles(&input, &options, &ctx()).unwrap();
    let textures: Vec<&(String, Vec<u8>)> = out.files.iter().filter(|(n, _)| n.starts_with("tiles/textures/")).collect();
    assert_eq!(textures.len(), 1);
    assert_eq!(out.texture_files, 1);
    assert_eq!(textures[0].0, "tiles/textures/0.png");
    let glbs: Vec<&(String, Vec<u8>)> = out.files.iter().filter(|(n, _)| n.ends_with(".glb")).collect();
    let mut referencing = 0;
    for (name, bytes) in &glbs {
        assert!(!contains(bytes, FAKE_PNG), "{name} embeds a copy of the shared texture");
        let (doc, _) = parse_glb(bytes).unwrap();
        for image in doc["images"].as_array().into_iter().flatten() {
            assert_eq!(image["uri"], "textures/0.png");
            referencing += 1;
        }
    }
    assert!(referencing > 3, "many tiles share one texture file ({referencing})");
}

#[test]
fn duplicate_and_data_uri_images_are_deduplicated() {
    let mut b = Builder::default();
    let mut first = b.grid(2, false, false);
    first["material"] = json!(0);
    let mut second = b.grid(2, false, false);
    second["material"] = json!(1);
    let view = b.image(FAKE_PNG);
    // "\x89PNG\r\n\x1a\nfake-texture-bytes-for-copy-check" as base64.
    let data_uri = "data:image/png;base64,iVBORw0KGgpmYWtlLXRleHR1cmUtYnl0ZXMtZm9yLWNvcHktY2hlY2s=";
    let input = b.finish(json!({
        "scenes": [{ "nodes": [0, 1] }],
        "nodes": [{ "mesh": 0 }, { "mesh": 1, "translation": [5.0, 0.0, 0.0] }],
        "meshes": [{ "primitives": [first] }, { "primitives": [second] }],
        "materials": [
            { "pbrMetallicRoughness": { "baseColorTexture": { "index": 0 } } },
            { "pbrMetallicRoughness": { "baseColorTexture": { "index": 1 } } },
        ],
        "textures": [{ "source": 0 }, { "source": 1 }],
        "images": [{ "bufferView": view, "mimeType": "image/png" }, { "uri": data_uri }],
    }));
    let out = encode_tiles(&input, &TilesOptions::default(), &ctx()).unwrap();
    let textures: Vec<&String> = out.files.iter().map(|(n, _)| n).filter(|n| n.starts_with("tiles/textures/")).collect();
    assert_eq!(textures, vec!["tiles/textures/0.png"], "identical bytes share one file");
}

#[test]
fn null_and_implicit_feature_ids_are_preserved() {
    let mut b = Builder::default();
    // Explicit IDs 0..=4 with nullFeatureId 2.
    let mut explicit = b.grid(4, true, false);
    let batch = explicit["attributes"]["_BATCHID"].take();
    explicit["attributes"].as_object_mut().unwrap().remove("_BATCHID");
    explicit["attributes"]["_FEATURE_ID_0"] = batch;
    explicit["extensions"] =
        json!({ "EXT_mesh_features": { "featureIds": [{ "attribute": 0, "featureCount": 4, "nullFeatureId": 2 }] } });
    // Implicit: the vertex index is the feature ID.
    let mut implicit = b.grid(1, false, false);
    implicit["extensions"] = json!({ "EXT_mesh_features": { "featureIds": [{ "featureCount": 4 }] } });
    // No IDs: synthesized from the node index, above every explicit ID (max 4 -> base 5).
    let plain = b.grid(1, false, false);
    let input = b.finish(json!({
        "scenes": [{ "nodes": [0, 1, 2] }],
        "nodes": [
            { "mesh": 0 },
            { "mesh": 1, "translation": [10.0, 0.0, 0.0] },
            { "mesh": 2, "translation": [20.0, 0.0, 0.0] },
        ],
        "meshes": [{ "primitives": [explicit] }, { "primitives": [implicit] }, { "primitives": [plain] }],
    }));
    let model = tiles::load_model(&input).unwrap();
    let explicit_vertices = 25;
    let soup = &model.soup;
    assert!(soup.feature[..explicit_vertices].contains(&tiles::NULL_FEATURE), "nullFeatureId kept null");
    assert!(!soup.feature[..explicit_vertices].contains(&2), "the null value is not a regular ID");
    assert_eq!(&soup.feature[explicit_vertices..explicit_vertices + 4], &[0, 1, 2, 3], "implicit vertex index IDs");
    assert_eq!(&soup.feature[explicit_vertices + 4..], &[5 + 2; 4], "synthesized node 2 -> 5 + 2");
    // Round trip through a single tile: the null value becomes the primitive's nullFeatureId.
    let out = encode_tiles(&input, &TilesOptions { max_triangles: 1_000, ..Default::default() }, &ctx()).unwrap();
    let tile = read_tile(&out.files.iter().find(|(n, _)| n.ends_with(".glb")).unwrap().1);
    let nulls: Vec<&Value> = tile.doc["meshes"][0]["primitives"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["extensions"]["EXT_mesh_features"]["featureIds"][0].get("nullFeatureId"))
        .collect();
    assert_eq!(nulls, vec![&json!(8)], "null maps to max + 1 of the primitive (IDs 0..=7)");
    let primitive = &tile.doc["meshes"][0]["primitives"][0];
    let accessor = primitive["attributes"]["_FEATURE_ID_0"].as_u64().unwrap() as usize;
    assert_eq!(tile.doc["accessors"][accessor]["componentType"], 5123);
    let all: BTreeSet<u64> = read_accessor(&tile.doc, &tile.bin, accessor).unwrap().iter().map(|f| f[0] as u64).collect();
    // Explicit {0,1,3,4} (2 is null -> 8), implicit {0,1,2,3}, synthesized {7}.
    assert_eq!(all, BTreeSet::from([0, 1, 2, 3, 4, 7, 8]));
    assert_eq!(primitive["extensions"]["EXT_mesh_features"]["featureIds"][0]["featureCount"], 6);
}

#[test]
fn huge_feature_ids_are_densely_renumbered() {
    let mut b = Builder::default();
    let mut grid = b.grid(1, false, false);
    let ids = b.f32s(&[3.0e9, 3.0e9, 7.0, 7.0], "SCALAR", 1);
    grid["attributes"]["_FEATURE_ID_0"] = json!(ids);
    grid["extensions"] = json!({ "EXT_mesh_features": { "featureIds": [{ "attribute": 0, "featureCount": 2 }] } });
    let input = b.finish(json!({ "scenes": [{ "nodes": [0] }], "nodes": [{ "mesh": 0 }], "meshes": [{ "primitives": [grid] }] }));
    let out = encode_tiles(&input, &TilesOptions::default(), &ctx()).unwrap();
    assert!(out.warnings.iter().any(|w| w.contains("densely renumbered")), "{:?}", out.warnings);
    let tile = read_tile(&out.files.iter().find(|(n, _)| n.ends_with(".glb")).unwrap().1);
    let features: BTreeSet<u64> = tile.primitives[0].2.iter().map(|&f| f as u64).collect();
    assert_eq!(features, BTreeSet::from([0, 1]), "order preserved: 7 -> 0, 3e9 -> 1");
}

#[test]
fn nested_external_tilesets_follow_the_contract() {
    let input = city(0.0);
    let options = TilesOptions { max_triangles: 6, simplify_grid: 8, nested: true, nested_levels: 4 };
    let out = encode_tiles(&input, &options, &ctx()).unwrap();
    let files: BTreeMap<&str, &Vec<u8>> = out.files.iter().map(|(n, d)| (n.as_str(), d)).collect();
    let subs: Vec<&str> = files.keys().copied().filter(|n| n.starts_with("sub_") && n.ends_with(".json")).collect();
    assert!(!subs.is_empty(), "expected external tilesets");
    let mut referenced = BTreeSet::new();
    let mut leaf_triangles = 0usize;
    for name in std::iter::once("tileset.json").chain(subs.iter().copied()) {
        let doc: Value = serde_json::from_slice(files[name]).unwrap();
        assert_eq!(doc["root"]["refine"], "REPLACE", "{name}");
        assert!(doc.get("extensionsRequired").is_none());
        let mut tiles = Vec::new();
        visit(&doc["root"], None, &mut tiles);
        assert!(tiles.len() <= 50_000);
        for (tile, parent) in tiles {
            assert_eq!(tile["refine"], "REPLACE");
            let error = tile["geometricError"].as_f64().unwrap();
            if let Some(parent) = parent {
                assert!(error < parent);
            }
            if let Some(uri) = tile["content"]["uri"].as_str() {
                if uri.ends_with(".json") {
                    assert!(tile.get("children").is_none(), "external reference tiles have no children");
                    let sub: Value = serde_json::from_slice(files[uri]).unwrap();
                    assert!(sub["root"]["geometricError"].as_f64().unwrap() < error);
                    referenced.insert(uri.to_string());
                } else if tile.get("children").is_none() {
                    leaf_triangles += read_tile(files[uri]).primitives.iter().map(|p| p.1.len()).sum::<usize>();
                }
            }
        }
    }
    assert_eq!(referenced.len(), subs.len());
    assert_eq!(leaf_triangles, out.triangles);
}

#[test]
fn large_tiles_use_u32_indices() {
    let mut b = Builder::default();
    let grid = b.grid(260, false, false);
    let input = b.finish(json!({ "scenes": [{ "nodes": [0] }], "nodes": [{ "mesh": 0 }], "meshes": [{ "primitives": [grid] }] }));
    let options = TilesOptions { max_triangles: 1_000_000, ..TilesOptions::default() };
    let out = encode_tiles(&input, &options, &ctx()).unwrap();
    let tile = read_tile(&out.files.iter().find(|(n, _)| n.ends_with(".glb")).unwrap().1);
    assert_eq!(tile.index_types, vec![5125]);
}

#[test]
fn compressed_and_skinned_inputs_are_rejected() {
    let mut b = Builder::default();
    let grid = b.grid(2, false, false);
    let draco = b.finish(json!({
        "extensionsUsed": ["KHR_draco_mesh_compression"], "nodes": [{ "mesh": 0 }], "meshes": [{ "primitives": [grid] }],
    }));
    assert!(matches!(encode_tiles(&draco, &TilesOptions::default(), &ctx()), Err(OptimizerError::UnsupportedInput(_))));
    let mut b = Builder::default();
    let grid = b.grid(2, false, false);
    let meshopt = b.finish(json!({
        "extensionsRequired": ["EXT_meshopt_compression"], "nodes": [{ "mesh": 0 }], "meshes": [{ "primitives": [grid] }],
    }));
    assert!(matches!(encode_tiles(&meshopt, &TilesOptions::default(), &ctx()), Err(OptimizerError::UnsupportedInput(_))));
    let mut b = Builder::default();
    let grid = b.grid(2, false, false);
    let skinned = b.finish(json!({
        "skins": [{ "joints": [0] }], "nodes": [{ "mesh": 0, "skin": 0 }], "meshes": [{ "primitives": [grid] }],
    }));
    assert!(matches!(encode_tiles(&skinned, &TilesOptions::default(), &ctx()), Err(OptimizerError::UnsupportedInput(_))));
    assert!(matches!(encode_tiles(b"nope", &TilesOptions::default(), &ctx()), Err(OptimizerError::InvalidInput(_))));
}

#[test]
fn far_away_roots_warn_about_the_ecef_path() {
    let out = encode_tiles(&city(6_000_000.0), &TilesOptions::default(), &ctx()).unwrap();
    assert!(out.warnings.iter().any(|w| w.contains("5000 km")), "{:?}", out.warnings);
    let near = encode_tiles(&city(0.0), &TilesOptions::default(), &ctx()).unwrap();
    assert!(near.warnings.is_empty(), "{:?}", near.warnings);
}

#[test]
fn convert_is_atomic_and_cancellable() {
    let dir = scratch("tiles-convert");
    let input = dir.join("city.glb");
    std::fs::write(&input, city(0.0)).unwrap();
    let output = dir.join("tiles");
    let cancel = CancelToken::new();
    cancel.cancel();
    let cancelled = OptimizeContext { cancel, ..ctx() };
    assert!(matches!(tiles::convert(&input, &output, &TilesOptions::default(), &cancelled), Err(OptimizerError::Cancelled)));
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no partial directory left behind");
    let report = tiles::convert(&input, &output, &TilesOptions { max_triangles: 2_000, ..Default::default() }, &ctx()).unwrap();
    assert!(report.nodes > 1);
    assert!(output.join("tileset.json").exists());
    assert!(matches!(tiles::convert(&input, &output, &TilesOptions::default(), &ctx()), Err(OptimizerError::OutputExists(_))));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cancelling_at_finalize_keeps_the_previous_output_and_cleans_up() {
    let dir = scratch("tiles-cancel-finalize");
    let input = dir.join("city.glb");
    let bytes = city(0.0);
    std::fs::write(&input, &bytes).unwrap();
    let output = dir.join("tiles");
    for force in [false, true] {
        if force {
            std::fs::create_dir(&output).unwrap();
            std::fs::write(output.join("old.txt"), b"previous tiles").unwrap();
        }
        let cancel = CancelToken::new();
        let token = cancel.clone();
        let progress = ProgressReporter::new(
            Pipeline::Tiles,
            Arc::new(move |event: &OptimizeProgress| {
                if event.stage == Stage::Finalize {
                    token.cancel();
                }
            }),
        );
        let ctx = OptimizeContext { cancel, progress, force };
        assert!(matches!(tiles::convert(&input, &output, &TilesOptions::default(), &ctx), Err(OptimizerError::Cancelled)));
        if force {
            assert_eq!(std::fs::read(output.join("old.txt")).unwrap(), b"previous tiles");
            assert_eq!(std::fs::read_dir(&output).unwrap().count(), 1);
        } else {
            assert!(!output.exists());
        }
        assert_eq!(std::fs::read(&input).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1 + usize::from(force));
    }
    std::fs::remove_dir_all(dir).unwrap();
}
