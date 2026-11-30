struct ProbeParams {
  pixel: vec2i,
  size: vec2i,
  hasIds: u32,
}

@group(0) @binding(0) var<uniform> probe: ProbeParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var idTex: texture_2d<u32>;
@group(0) @binding(3) var<storage, read_write> result: array<u32>;

@compute @workgroup_size(9)
fn depthProbe(@builtin(local_invocation_index) lane: u32) {
  let local = vec2i(i32(lane % 3u), i32(lane / 3u));
  let pixel = probe.pixel + local - 1;
  let valid = all(pixel >= vec2i(0)) && all(pixel < probe.size);
  var d = 0.0;
  var id = vec2u(0);
  if (valid) {
    d = textureLoad(depthTex, pixel, 0);
    if (probe.hasIds != 0u) { id = textureLoad(idTex, local, 0).xy; }
  }
  result[lane] = bitcast<u32>(d);
  result[9u + lane * 2u] = id.x;
  result[10u + lane * 2u] = id.y;
  if (lane == 0u) {
    result[27] = 0u;
    result[28] = 0u;
    result[29] = 0u;
    result[30] = 0u;
    result[31] = 0u;
  }
}
