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

struct Output {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
}
const quad = array<vec2f, 6>(
  vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
  vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1),
);

@vertex
fn vsPoints(@builtin(vertex_index) vertex: u32, @builtin(instance_index) slot: u32) -> Output {
  let index = vertex / 6u * 3u;
  let xy = packed[index];
  let z = packed[index + 1u];
  let local = vec4f(f32(xy & 65535u), f32(xy >> 16u), f32(z & 65535u), 1);
  let chunk = chunks[slot];
  let relative = vec3f(dot(chunk.row0, local), dot(chunk.row1, local), dot(chunk.row2, local));
  let center = frame.projection * (frame.rotation * vec4f(relative, 1));
  let size = max(vec2f(1), frame.eyeAndPointSize.w * frame.resolution.zw / frame.resolution.xy);
  let shift = quad[vertex % 6u] * size / frame.resolution.zw * center.w;
  return Output(center + vec4f(shift, 0, 0), unpack4x8unorm(packed[index + 2u]));
}

@fragment
fn fsPoints(input: Output) -> @location(0) vec4f {
  return vec4f(input.color.rgb, 1);
}
