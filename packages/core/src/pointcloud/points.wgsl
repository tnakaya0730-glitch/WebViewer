struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
  eyeAndPointSize: vec4f,
  resolution: vec4f,
}
struct Chunk { row0: vec4f, row1: vec4f, row2: vec4f }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> chunks: array<Chunk>;
@group(0) @binding(2) var<storage, read> packed: array<u32>;

@group(0) @binding(3) var<storage, read> chunkMeta: array<vec4u>;
@group(1) @binding(0) var<uniform> pick: vec4f;

struct Output {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
  @location(1) @interpolate(flat) id: vec2u,
}
const quad = array<vec2f, 6>(
  vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
  vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1),
);

fn pointHash(xy: u32, z: u32) -> u32 {
  var x = xy ^ (z * 0x9e3779b9u);
  x = (x ^ (x >> 16u)) * 0x7feb352du;
  x = (x ^ (x >> 15u)) * 0x846ca68bu;
  return x ^ (x >> 16u);
}

fn pointVertex(vertex: u32, slot: u32) -> Output {
  let index = vertex / 6u * 3u;
  let xy = packed[index];
  let z = packed[index + 1u];
  let layerMeta = chunkMeta[slot];
  let opacity = bitcast<f32>(layerMeta.y);
  if (opacity < 1.0 && pointHash(xy, z) >= u32(ceil(opacity * 4294967296.0))) {
    return Output(vec4f(2, 2, 0, 1), vec4f(0), vec2u(0));
  }
  let id = select(vec2u(0), vec2u(index / 3u + 1u, (2u << 30u) | (layerMeta.x << 16u) | slot), (layerMeta.z & 1u) != 0u);
  let local = vec4f(f32(xy & 65535u), f32(xy >> 16u), f32(z & 65535u), 1);
  let chunk = chunks[slot];
  let relative = vec3f(dot(chunk.row0, local), dot(chunk.row1, local), dot(chunk.row2, local));
  let center = frame.projection * (frame.rotation * vec4f(relative, 1));
  let size = max(vec2f(1), frame.eyeAndPointSize.w * frame.resolution.zw / frame.resolution.xy);
  let shift = quad[vertex % 6u] * size / frame.resolution.zw * center.w;
  return Output(center + vec4f(shift, 0, 0), unpack4x8unorm(packed[index + 2u]), id);
}

@vertex
fn vsPoints(@builtin(vertex_index) vertex: u32, @builtin(instance_index) slot: u32) -> Output {
  return pointVertex(vertex, slot);
}

@fragment
fn fsPoints(input: Output) -> @location(0) vec4f {
  return vec4f(input.color.rgb, 1);
}

@vertex
fn vsPointsPick(@builtin(vertex_index) vertex: u32, @builtin(instance_index) slot: u32) -> Output {
  var out = pointVertex(vertex, slot);
  let clip = out.position;
  out.position = vec4f((clip.xy * pick.xy + clip.w * pick.zw) / 3.0, clip.zw);
  return out;
}

@fragment
fn fsPointsPick(input: Output) -> @location(0) vec2u {
  return input.id;
}
