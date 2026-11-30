struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
}
struct Chunk { row0: vec4f, row1: vec4f, row2: vec4f }
struct FeatureState { tint: u32, flags: u32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> chunks: array<Chunk>;
@group(0) @binding(2) var<storage, read> features: array<FeatureState>;

@group(0) @binding(3) var<storage, read> chunkMeta: array<vec4u>;
struct Material {
  uvOffset: vec2f, uvScale: vec2f, layer: i32, flags: u32, alphaCutoff: f32, pad: f32,
}
@group(0) @binding(4) var<storage, read> materials: array<Material>;
@group(0) @binding(5) var uTexArray: texture_2d_array<f32>;
@group(0) @binding(6) var uTexSampler: sampler;
@group(0) @binding(7) var uCompressedTexArray: texture_2d_array<f32>;
@group(1) @binding(0) var<uniform> pick: vec4f;
override DITHER: bool = false;
override TEXTURED: bool = true;

struct Vertex {
  @location(0) position: vec3f,
  @location(1) normal: u32,
  @location(2) color: vec4f,
  @location(3) ids: vec2u,
  @location(4) uv: vec2f,
}
struct Output {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) @interpolate(flat) featureId: u32,
  @location(2) @interpolate(flat) opacity: f32,
  @location(3) @interpolate(flat) packedId: u32,
  @location(4) uv: vec2f,
  @location(5) @interpolate(flat) material: u32,
}

fn materialAt(slot: u32) -> Material {
  if (slot == 65535u) { return Material(vec2f(0), vec2f(0), -1, 0u, 0.5, 0.0); }
  return materials[slot];
}

fn wrapCoordinate(value: f32, mode: u32) -> f32 {
  if (mode == 1u) { return clamp(value, 0, 1); }
  if (mode == 2u) { return 1.0 - abs(fract(value * 0.5) * 2.0 - 1.0); }
  return fract(value);
}

fn wrapUv(raw: vec2f, flags: u32) -> vec2f {
  return vec2f(wrapCoordinate(raw.x, flags & 3u), wrapCoordinate(raw.y, (flags >> 2u) & 3u));
}

fn unpackNormal(packed: u32) -> vec3f {
  let f = unpack2x16snorm(packed);
  let z = 1.0 - abs(f.x) - abs(f.y);
  let adjusted = f + select(vec2f(-1), vec2f(1), f < vec2f(0)) * max(-z, 0.0);
  return normalize(vec3f(adjusted, z));
}

fn meshVertex(vertex: Vertex) -> Output {
  let flags = features[vertex.ids.x].flags;
  if ((flags & 1u) != 0u) {
    let nan = bitcast<f32>(0x7fc00000u | flags);
    return Output(vec4f(nan), vec4f(0), vertex.ids.x, 0, 0u, vec2f(0), 65535u);
  }
  let slot = vertex.ids.y & 65535u;
  let chunk = chunks[slot];
  let layerMeta = chunkMeta[slot];
  let local = vec4f(vertex.position, 1);
  let p = vec3f(dot(chunk.row0, local), dot(chunk.row1, local), dot(chunk.row2, local));
  let n = unpackNormal(vertex.normal);
  let normal = normalize(vec3f(dot(chunk.row0.xyz, n), dot(chunk.row1.xyz, n), dot(chunk.row2.xyz, n)));
  let matSlot = vertex.ids.y >> 16u;
  let mat = materialAt(matSlot);
  let shade = 0.44 + 0.56 * max(0, dot(normal, normalize(vec3f(0.51, 0.86, 0.32))));
  let light = select(shade, 1.0, (mat.flags & 64u) != 0u);
  return Output(frame.projection * (frame.rotation * vec4f(p, 1)), vec4f(vertex.color.rgb * light, vertex.color.a),
    vertex.ids.x, bitcast<f32>(layerMeta.y), (layerMeta.z << 29u) | (1u << 30u) | (layerMeta.x << 16u) | slot,
    vertex.uv * mat.uvScale + mat.uvOffset, matSlot);
}

fn bayer(pixel: vec2i) -> f32 {
  let thresholds = array<u32, 16>(0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5);
  let index = u32((pixel.y & 3) * 4 + (pixel.x & 3));
  return (f32(thresholds[index]) + 0.5) / 16.0;
}

@vertex
fn vsMesh(vertex: Vertex) -> Output { return meshVertex(vertex); }

@vertex
fn vsMeshPick(vertex: Vertex) -> Output {
  var out = meshVertex(vertex);
  let clip = out.position;
  out.position = vec4f((clip.xy * pick.xy + clip.w * pick.zw) / 3.0, clip.zw);
  return out;
}

@fragment
fn fsMeshPick(input: Output) -> @location(0) vec2u {
  let origin = vec2i(round((pick.xy - vec2f(pick.z, -pick.w) - 3.0) * 0.5));
  let pixel = origin + vec2i(input.position.xy);
  let mat = materialAt(input.material);
  var alpha = input.color.a;
  if ((mat.flags & 48u) != 0u && mat.layer >= 0) {
    let uv = wrapUv(input.uv, mat.flags);
    if ((mat.flags & 128u) != 0u) {
      alpha *= textureSampleLevel(uCompressedTexArray, uTexSampler, uv, mat.layer, 0.0).a;
    } else {
      alpha *= textureSampleLevel(uTexArray, uTexSampler, uv, mat.layer, 0.0).a;
    }
  }
  if ((mat.flags & 16u) != 0u && alpha < mat.alphaCutoff) { discard; }
  let opacity = input.opacity * select(1.0, alpha, (mat.flags & 32u) != 0u);
  if (opacity < bayer(pixel)) { discard; }
  let id = input.packedId & ~(1u << 29u);
  return select(vec2u(0), vec2u(input.featureId + 1u, id), (input.packedId & (1u << 29u)) != 0u);
}

@fragment
fn fsMesh(input: Output) -> @location(0) vec4f {
  let rawUv = input.uv;
  let ddx = dpdx(rawUv);
  let ddy = dpdy(rawUv);
  let mat = materialAt(input.material);
  var texel = vec4f(1);
  if (TEXTURED && mat.layer >= 0) {
    let uv = wrapUv(rawUv, mat.flags);
    if ((mat.flags & 128u) != 0u) {
      texel = textureSampleGrad(uCompressedTexArray, uTexSampler, uv, mat.layer, ddx, ddy);
    } else {
      texel = textureSampleGrad(uTexArray, uTexSampler, uv, mat.layer, ddx, ddy);
    }
  }
  let alpha = input.color.a * texel.a;
  if ((mat.flags & 16u) != 0u && alpha < mat.alphaCutoff) { discard; }
  let blend = (mat.flags & 32u) != 0u;
  let opacity = input.opacity * select(1.0, alpha, blend);
  if ((DITHER || blend) && opacity < bayer(vec2i(input.position.xy))) { discard; }
  let state = features[input.featureId];
  let shaded = input.color.rgb * texel.rgb;
  let color = select(shaded, mix(shaded, unpack4x8unorm(state.tint).rgb, 0.72), (state.flags & 2u) != 0u);
  return vec4f(color, 0.0);
}
