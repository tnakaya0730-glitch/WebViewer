struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
  eyeAndPointSize: vec4f,
  resolution: vec4f,
  sceneFlags: vec4u,
  edlParams: vec4f,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var colorA: texture_2d<f32>;
@group(0) @binding(2) var depthTexture: texture_depth_2d;

@vertex
fn vsFullscreen(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
  let corners = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(corners[vertex], 0, 1);
}

const s = 0.7071067811865476;
const directions = array<vec2f, 8>(
  vec2f(1, 0), vec2f(s, s), vec2f(0, 1), vec2f(-s, s),
  vec2f(-1, 0), vec2f(-s, -s), vec2f(0, -1), vec2f(s, -s),
);

@fragment
fn fsEdl(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let center = vec2i(pixel.xy);
  let color = textureLoad(colorA, center, 0);
  let dc = textureLoad(depthTexture, center, 0);
  if (color.a <= 0.5 || dc <= 0.0) { return color; }
  let radius = frame.edlParams.y * frame.edlParams.z;
  let edge = vec2i(frame.resolution.zw) - 1;
  var total = 0.0;
  for (var n = 0u; n < 8u; n++) {
    let neighbor = clamp(center + vec2i(round(directions[n] * radius)), vec2i(0), edge);
    let dn = textureLoad(depthTexture, neighbor, 0);
    if (dn > 0.0) {
      total += max(0.0, log2(max(dn, 1e-7) / dc));
    }
  }
  let response = total / 8.0;
  let shade = exp(-response * 300.0 * frame.edlParams.x);
  return vec4f(color.rgb * shade, color.a);
}
