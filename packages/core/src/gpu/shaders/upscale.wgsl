struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
  eyeAndPointSize: vec4f,
  resolution: vec4f,
  sceneFlags: vec4u,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var colorTexture: texture_2d<f32>;
@group(0) @binding(2) var bilinear: sampler;

@vertex
fn vsFullscreen(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(p[vertex], 0, 1);
}

@fragment
fn fsUpscale(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let canvas = frame.resolution.xy;
  let viewportSize = frame.resolution.zw;
  // Interpolate only active texels, including at the border of the viewport.
  let region = clamp(frag.xy * viewportSize / canvas, vec2f(0.5), viewportSize - 0.5);
  return vec4f(textureSample(colorTexture, bilinear, region / canvas).rgb, 1);
}
