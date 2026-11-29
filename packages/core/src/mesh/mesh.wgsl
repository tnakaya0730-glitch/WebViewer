struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
}
struct Chunk { row0: vec4f, row1: vec4f, row2: vec4f }
struct FeatureState { tint: u32, flags: u32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> chunks: array<Chunk>;
@group(0) @binding(2) var<storage, read> features: array<FeatureState>;

struct Vertex {
  @location(0) position: vec3f,
  @location(1) normal: u32,
  @location(2) color: vec4f,
  @location(3) ids: vec2u,
}
struct Output {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
  @location(1) @interpolate(flat) featureId: u32,
}

fn unpackNormal(packed: u32) -> vec3f {
  let f = unpack2x16snorm(packed);
  let z = 1.0 - abs(f.x) - abs(f.y);
  let adjusted = f + select(vec2f(-1), vec2f(1), f < vec2f(0)) * max(-z, 0.0);
  return normalize(vec3f(adjusted, z));
}

@vertex
fn vsMesh(vertex: Vertex) -> Output {
  let flags = features[vertex.ids.x].flags;
  if ((flags & 1u) != 0u) {
    let nan = bitcast<f32>(0x7fc00000u | flags);
    return Output(vec4f(nan), vec3f(0), vertex.ids.x);
  }
  let chunk = chunks[vertex.ids.y & 65535u];
  let local = vec4f(vertex.position, 1);
  let p = vec3f(dot(chunk.row0, local), dot(chunk.row1, local), dot(chunk.row2, local));
  let normal = unpackNormal(vertex.normal);
  let light = 0.44 + 0.56 * max(0, dot(normal, normalize(vec3f(0.51, 0.86, 0.32))));
  return Output(frame.projection * (frame.rotation * vec4f(p, 1)), vertex.color.rgb * light, vertex.ids.x);
}

@fragment
fn fsMesh(input: Output) -> @location(0) vec4f {
  let state = features[input.featureId];
  let color = select(input.color, mix(input.color, unpack4x8unorm(state.tint).rgb, 0.72), (state.flags & 2u) != 0u);
  return vec4f(color, 0);
}
