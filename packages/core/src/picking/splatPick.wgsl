@group(0) @binding(4) var<storage, read> projected: array<u32>;
@group(0) @binding(5) var<storage, read> controlAndStats: array<u32>;
@group(0) @binding(6) var<storage, read_write> segLogT: array<f32>;
@group(0) @binding(7) var<storage, read> sortedRefs: array<u32>;
@group(0) @binding(8) var<uniform> uPageTable: array<vec4u, 4096>;
@group(0) @binding(9) var<uniform> layerTable: array<vec4u, 256>;

var<workgroup> prefixA: array<f32, 256>;
var<workgroup> prefixB: array<f32, 256>;
var<workgroup> frontLogT: f32;
var<workgroup> selected: atomic<u32>;
var<workgroup> candidateLane: u32;
var<workgroup> selectedSegment: u32;
var<workgroup> lastContributingLane: atomic<u32>;

const LOG_HALF = -0.6931471805599453;

fn opaqueDepth() -> f32 {
  return max(0.0, bitcast<f32>(result[4]));
}

fn logTransmission(i: u32, dOpaque: f32) -> f32 {
  if (i >= controlAndStats[15]) { return 0.0; }
  let start = i * 6u;
  let z = bitcast<f32>(projected[start + 2u]);
  if (z <= dOpaque) { return 0.0; }
  let axis = unpack2x16float(projected[start + 3u]);
  let word4 = projected[start + 4u];
  let minor = unpack2x16float(word4).x;
  let cut = vec2(f32((word4 >> 16u) & 255u), f32((word4 >> 24u) & 255u)) * (MAX_SPLAT_CUTOFF / 255.0);
  let axisSq = dot(axis, axis);
  if (axisSq == 0.0 || minor == 0.0) { return 0.0; }
  let center = vec2f(bitcast<f32>(projected[start]), bitcast<f32>(projected[start + 1u]));
  let ndc = ((vec2f(probe.pixel) + 0.5) / vec2f(probe.size) * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let delta = (ndc - center) * vec2f(probe.size) * 0.5;
  let uv = vec2f(dot(delta, axis) / axisSq, dot(delta, vec2f(-axis.y, axis.x)) / (sqrt(axisSq) * minor));
  if (any(abs(uv) > vec2f(1.0))) { return 0.0; }
  let local = uv * cut;
  let a = unpack4x8unorm(projected[start + 5u]).a;
  let alpha = min(0.99, a * exp(-0.5 * dot(local, local)));
  if (alpha < 1.0 / 255.0) { return 0.0; }
  return log(1.0 - alpha);
}

fn inclusiveScan(lane: u32, value: f32) -> f32 {
  prefixA[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 256u; stride *= 2u) {
    prefixB[lane] = prefixA[lane];
    if (lane >= stride) { prefixB[lane] += prefixA[lane - stride]; }
    workgroupBarrier();
    prefixA[lane] = prefixB[lane];
    workgroupBarrier();
  }
  let sum = prefixA[lane];
  workgroupBarrier();
  return sum;
}

@compute @workgroup_size(256)
fn csSplatPickSegment(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let segment = group.y * 65535u + group.x;
  let sample = logTransmission(segment * 256u + lane, opaqueDepth());
  prefixA[lane] = sample;
  workgroupBarrier();
  for (var stride = 128u; stride > 0u; stride /= 2u) {
    if (lane < stride) { prefixA[lane] += prefixA[lane + stride]; }
    workgroupBarrier();
  }
  if (lane == 0u) { segLogT[segment] = prefixA[0]; }
}

@compute @workgroup_size(256)
fn csSplatPickResolve(@builtin(local_invocation_index) lane: u32) {
  let count = controlAndStats[15];
  let segments = (count + 255u) / 256u;
  let stride = (segments + 255u) / 256u;
  let begin = lane * stride;
  let end = min(begin + stride, segments);
  var total = 0.0;
  for (var j = begin; j < end; j++) { total += segLogT[segments - j - 1u]; }
  let sum = inclusiveScan(lane, total);
  if (lane == 0u) { atomicStore(&selected, 0xffffffffu); }
  workgroupBarrier();
  if (sum < LOG_HALF) { atomicMin(&selected, lane); }
  workgroupBarrier();
  if (lane == 0u) { candidateLane = atomicLoad(&selected); }
  let candidate = workgroupUniformLoad(&candidateLane);
  if (candidate == 0xffffffffu) { return; }
  if (lane == candidate) {
    var prior = 0.0;
    if (lane > 0u) { prior = prefixA[lane - 1u]; }
    selectedSegment = 0xffffffffu;
    for (var j = begin; j < end; j++) {
      let segment = segments - j - 1u;
      let contribution = segLogT[segment];
      let next = prior + contribution;
      // The parallel prefix and sequential sum can round differently at the threshold.
      if (contribution < 0.0) {
        selectedSegment = segment;
        frontLogT = prior;
        if (next < LOG_HALF) { break; }
      }
      prior = next;
    }
  }
  let segment = workgroupUniformLoad(&selectedSegment);
  if (segment == 0xffffffffu) { return; }
  let i = segment * 256u + 255u - lane;
  let sample = logTransmission(i, opaqueDepth());
  let inclusive = inclusiveScan(lane, sample);
  let prefix = workgroupUniformLoad(&frontLogT);
  if (lane == 0u) {
    atomicStore(&selected, 0xffffffffu);
    atomicStore(&lastContributingLane, 0u);
  }
  workgroupBarrier();
  if (sample < 0.0) {
    atomicMax(&lastContributingLane, lane + 1u);
    if (prefix + inclusive < LOG_HALF) { atomicMin(&selected, lane); }
  }
  workgroupBarrier();
  let crossing = atomicLoad(&selected);
  let winner = select(crossing, atomicLoad(&lastContributingLane) - 1u, crossing == 0xffffffffu);
  if (lane == winner) {
    let layer = uPageTable[sortedRefs[i] >> 16u].x;
    result[27] = select(2u, 1u, layerTable[layer].z != 0u);
    result[28] = i;
    result[29] = projected[i * 6u + 2u];
    result[30] = layer;
    result[31] = bitcast<u32>(exp(prefix + inclusive));
  }
}
