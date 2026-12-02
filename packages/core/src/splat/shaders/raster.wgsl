@group(0) @binding(4) var<storage, read> projectedOut: array<u32>;

struct Vertex {
  @builtin(position) position: vec4<f32>,
  @location(0) local: vec2<f32>,
  @location(1) @interpolate(flat) payload: vec2<u32>,
}

@vertex
fn vsSplat(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> Vertex {
  let start = instance * 6u;
  let axis = unpack2x16float(projectedOut[start + 3u]);
  let len = length(axis);
  if (len == 0.0) { return Vertex(vec4(2.0, 2.0, 0.0, 1.0), vec2(0.0), vec2(0u)); }
  let rgbaWord = projectedOut[start + 5u];
  let alpha = f32(rgbaWord >> 24u) / 255.0;
  var maxR2 = -1.0;
  if ((rgbaWord >> 24u) != 0u) { maxR2 = 2.0 * log(255.0 * alpha) + 1e-4; }
  let word4 = projectedOut[start + 4u];
  let minor = unpack2x16float(word4).x;
  let cut = vec2(f32((word4 >> 16u) & 255u), f32((word4 >> 24u) & 255u)) * (MAX_SPLAT_CUTOFF / 255.0);
  let ortho = vec2(-axis.y, axis.x) * (minor / len);
  let corner = vec2(select(-1.0, 1.0, vertex % 2u == 1u), select(-1.0, 1.0, vertex >= 2u));
  let offset = (corner.x * axis + corner.y * ortho) * 2.0 / uFrame.viewport;
  let ndc = vec2(bitcast<f32>(projectedOut[start]), bitcast<f32>(projectedOut[start + 1u])) + offset;
  let z = bitcast<f32>(projectedOut[start + 2u]);
  return Vertex(vec4(ndc, z, 1.0), corner * cut, vec2(rgbaWord, bitcast<u32>(maxR2)));
}

@fragment
fn fsSplat(inVertex: Vertex) -> @location(0) vec4<f32> {
  let r2 = dot(inVertex.local, inVertex.local);
  if (r2 > bitcast<f32>(inVertex.payload.y)) { discard; }
  let rgba = unpack4x8unorm(inVertex.payload.x);
  let alpha = rgba.a * exp(-0.5 * r2);
  if (alpha < 1.0 / 255.0) { discard; }
  return vec4(rgba.rgb * alpha, alpha);
}
