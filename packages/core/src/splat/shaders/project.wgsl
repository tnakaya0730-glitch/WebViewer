@group(0) @binding(4) var<storage, read> streamA: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> streamB: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read> chunkTable: array<Chunk>;
@group(0) @binding(7) var<storage, read> sortedRefs: array<u32>;
@group(0) @binding(8) var<storage, read_write> projectedOut: array<u32>;
@group(0) @binding(9) var<storage, read_write> controlAndStats: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read> streamC: array<vec4<u32>>;
@group(0) @binding(11) var<storage, read> streamCAlt: array<vec4<u32>>;

var<workgroup> statsVisible: atomic<u32>;
var<workgroup> statsArea: atomic<u32>;
var<workgroup> statsFraction: atomic<u32>;

fn quaternion(packed: u32) -> vec4<f32> {
  let largest = packed >> 30u;
  var q = vec4(0.0);
  var word = packed;
  for (var i = 3i; i >= 0i; i--) {
    if (u32(i) == largest) { continue; }
    q[i] = f32(word & 511u) * (0.7071067811865476 / 511.0) * select(1.0, -1.0, (word & 512u) != 0u);
    word >>= 10u;
  }
  q[largest] = sqrt(max(0.0, 1.0 - dot(q, q)));
  return q;
}

fn rotation(q: vec4<f32>) -> mat3x3<f32> {
  let x = q.x;
  let y = q.y;
  let z = q.z;
  let w = q.w;
  return mat3x3(
    vec3(1.0 - 2.0 * (y*y + z*z), 2.0 * (x*y + w*z), 2.0 * (x*z - w*y)),
    vec3(2.0 * (x*y - w*z), 1.0 - 2.0 * (x*x + z*z), 2.0 * (y*z + w*x)),
    vec3(2.0 * (x*z + w*y), 2.0 * (y*z - w*x), 1.0 - 2.0 * (x*x + y*y)),
  );
}

fn shByte(coefficients: array<vec4<u32>, 3>, i: u32) -> f32 {
  let word = coefficients[i / 16u][(i % 16u) / 4u];
  let signedValue = f32((word >> (8u * (i % 4u))) & 255u) - 128.0;
  return signedValue / select(127.0, 128.0, signedValue < 0.0);
}

fn shCoefficients(index: u32) -> array<vec4<u32>, 3> {
  let base = index * 3u;
  return array<vec4<u32>, 3>(streamC[base], streamC[base + 1u], streamC[base + 2u]);
}

fn shSplitCoefficients(index: u32) -> array<vec4<u32>, 3> {
  // The projection settings reuse the radix shift word for the Stream C boundary.
  if (index < uSplat.radixShift) { return shCoefficients(index); }
  let base = (index - uSplat.radixShift) * 3u;
  return array<vec4<u32>, 3>(streamCAlt[base], streamCAlt[base + 1u], streamCAlt[base + 2u]);
}

fn sh(coefficients: array<vec4<u32>, 3>, direction: vec3<f32>) -> vec3<f32> {
  let x = direction.x;
  let y = direction.y;
  let z = direction.z;
  let xx = x*x;
  let yy = y*y;
  let zz = z*z;
  let basis = array<f32, 15>(
    -0.4886025119*y, 0.4886025119*z, -0.4886025119*x,
    1.0925484306*x*y, -1.0925484306*y*z, 0.3153915653*(2.0*zz - xx - yy),
    -1.0925484306*x*z, 0.5462742153*(xx - yy),
    -0.5900435899*y*(3.0*xx - yy), 2.8906114426*x*y*z, -0.4570457995*y*(4.0*zz - xx - yy),
    0.3731763326*z*(2.0*zz - 3.0*xx - 3.0*yy), -0.4570457995*x*(4.0*zz - xx - yy),
    1.4453057213*z*(xx - yy), -0.5900435899*x*(xx - 3.0*yy),
  );
  var rgb = vec3(0.0);
  for (var k = 0u; k < 15u; k++) {
    rgb += basis[k] * vec3(shByte(coefficients, 3u*k), shByte(coefficients, 3u*k+1u), shByte(coefficients, 3u*k+2u));
  }
  return rgb;
}

struct Footprint {
  center: vec2<f32>,
  major: vec2<f32>,
  minor: f32,
  cutMajor: f32,
  cutMinor: f32,
  alpha: f32,
  depth: f32,
}

fn makeFootprint(a: vec4<u32>, b: vec4<u32>, linear: mat3x3<f32>, world: vec3<f32>, layerOpacity: f32) -> Footprint {
  var result: Footprint;
  let p = cameraRelative(world);
  let z = -p.z;
  let alpha = f32(a.w >> 24u) / 255.0 * layerOpacity;
  if (z <= uFrame.near || alpha < 1.0 / 255.0) { return result; }

  let q = p.xy / z;
  let t = clamp(q, -1.3 * uFrame.tanHalfFov, 1.3 * uFrame.tanHalfFov);
  let fz = uFrame.focal / z;
  let rowX = vec3(fz.x, 0.0, fz.x*t.x);
  let rowY = vec3(0.0, fz.y, fz.y*t.y);
  let viewRot = mat3x3(uFrame.view[0].xyz, uFrame.view[1].xyz, uFrame.view[2].xyz);
  let oriented = (viewRot * linear) * rotation(quaternion(b.x));
  let scaleXY = unpack2x16float(b.y);
  let logs = vec3(scaleXY, unpack2x16float(b.z).x);
  let scales = exp(clamp(logs, vec3(-40.0), vec3(20.0)));
  let rs = mat3x3(oriented[0]*scales.x, oriented[1]*scales.y, oriented[2]*scales.z);
  var screenX = rowX * rs;
  var screenY = rowY * rs;
  let largest = max(abs(screenX), abs(screenY));
  let maxAbs = max(largest.x, max(largest.y, largest.z));
  var s = 1.0;
  var filterVariance = 0.3;
  var filterDet = 0.09;
  var detFloor = 1e-12;
  // Normalize before the fourth-power terms in the Gram determinant and eigenvalue calculation.
  if (maxAbs > 4294967296.0) {
    s = ldexp(1.0, i32(ceil(log2(maxAbs))));
    screenX /= s;
    screenY /= s;
    let invS = 1.0 / s;
    filterVariance = (0.3 * invS) * invS;
    filterDet = (((0.09 * invS) * invS) * invS) * invS;
    detFloor = (((1e-12 * invS) * invS) * invS) * invS;
  }
  let rawX = dot(screenX, screenX);
  let rawY = dot(screenY, screenY);
  let crossXY = dot(screenX, screenY);
  let covX = rawX + filterVariance;
  let covY = rawY + filterVariance;

  // The squared Gram determinant avoids cancellation for very elongated splats.
  let crossScreen = cross(screenX, screenY);
  var detRaw = dot(crossScreen, crossScreen);
  var detFiltered = detRaw + filterVariance*(rawX + rawY) + filterDet;
  var minorScale = s;
  var minorFloor = filterVariance;
  if (s > 1.0 && detRaw < 1e-36) {
    // Preserve very thin splats whose normalized squared cross product is subnormal.
    // Move two powers of the scale into the determinant before squaring.
    let crossWorld = crossScreen * s;
    detRaw = dot(crossWorld, crossWorld);
    detFiltered = detRaw + 0.3*(rawX + rawY) + (0.09 / s) / s;
    detFloor = (1e-12 / s) / s;
    minorScale = 1.0;
    minorFloor = 0.3;
  }
  var opacity = alpha;
  if ((b.w & 1u) != 0u) { opacity *= sqrt(detRaw / max(detFiltered, detFloor)); }
  if (opacity < 1.0 / 255.0) { return result; }
  let cutoff = sqrt(max(0.0, 2.0 * log(255.0 * opacity)));
  let delta = 0.5*(covX - covY);
  let mid = 0.5*(covX + covY);
  let spread = length(vec2(delta, crossXY));
  let eigenMajor = mid + spread;
  let sigmaMajor = sqrt(eigenMajor) * s;
  let sigmaMinor = sqrt(max(minorFloor, detFiltered / eigenMajor)) * minorScale;
  // Bound each quad axis independently and preserve its Gaussian coordinates.
  let major = min(cutoff * sigmaMajor, uSplat.maxRadius);
  if (major < 0.5) { return result; }
  let minor = min(cutoff * sigmaMinor, uSplat.maxRadius);
  let cutMajor = major / sigmaMajor;
  let cutMinor = minor / sigmaMinor;
  // Half-angle eigenvector of the symmetric screen covariance.
  var angle = 0.0;
  if (spread > 0.0) { angle = 0.5 * atan2(2.0*crossXY, covX - covY); }
  let direction = vec2(cos(angle), sin(angle));
  let center = q * uFrame.focal * 2.0 / uFrame.viewport;
  let extent = (abs(direction) * major + abs(direction.yx) * minor) * 2.0 / uFrame.viewport;
  if (any(abs(center) > vec2(1.0) + extent)) { return result; }
  return Footprint(center, direction * major, minor, cutMajor, cutMinor, min(0.99, opacity), uFrame.near / z);
}

fn writeFootprint(i: u32, footprint: Footprint, rgb: vec3<f32>) {
  let start = i * 6u;
  if (footprint.alpha == 0.0) {
    // A zero major axis marks a rejected splat for rasterization and picking.
    projectedOut[start + 3u] = 0u;
    return;
  }
  projectedOut[start] = bitcast<u32>(footprint.center.x);
  projectedOut[start + 1u] = bitcast<u32>(footprint.center.y);
  projectedOut[start + 2u] = bitcast<u32>(footprint.depth);
  projectedOut[start + 3u] = pack2x16float(footprint.major);
  let cmaj = u32(ceil(clamp(footprint.cutMajor / MAX_SPLAT_CUTOFF, 0.0, 1.0) * 255.0));
  let cmin = u32(ceil(clamp(footprint.cutMinor / MAX_SPLAT_CUTOFF, 0.0, 1.0) * 255.0));
  projectedOut[start + 4u] = (pack2x16float(vec2(footprint.minor, 0.0)) & 0xffffu) | (cmaj << 16u) | (cmin << 24u);
  projectedOut[start + 5u] = pack4x8unorm(vec4(max(rgb, vec3(0.0)), footprint.alpha));
  if (footprint.alpha > 0.0) {
    atomicAdd(&statsVisible, 1u);
    let area = length(footprint.major) * footprint.minor * 0.25;
    // Keep sub-unit areas until workgroup accumulation, then publish in units of 16 px².
    atomicAdd(&statsArea, u32(min(floor(area), 16777214.0)));
    atomicAdd(&statsFraction, u32(round(fract(area) * 256.0)));
  }
}

fn resetStats(lane: u32) {
  if (lane == 0u) {
    atomicStore(&statsVisible, 0u);
    atomicStore(&statsArea, 0u);
    atomicStore(&statsFraction, 0u);
  }
  workgroupBarrier();
}

fn flushStats(lane: u32) {
  workgroupBarrier();
  if (lane == 0u) {
    let n = atomicLoad(&statsVisible);
    if (n == 0u) { return; }
    atomicAdd(&controlAndStats[12], n);
    atomicSub(&controlAndStats[13], n);
    let area = atomicLoad(&statsArea) + (atomicLoad(&statsFraction) + 128u) / 256u;
    var current = atomicLoad(&controlAndStats[14]);
    loop {
      let desired = current + min(area, 0xffffffffu - current);
      let exchange = atomicCompareExchangeWeak(&controlAndStats[14], current, desired);
      if (exchange.exchanged) { break; }
      current = exchange.old_value;
    }
  }
}

struct Splat {
  index: u32,
  a: vec4<u32>,
  b: vec4<u32>,
  linear: mat3x3<f32>,
  world: vec3<f32>,
  color: vec3<f32>,
  opacity: f32,
}

fn splatAt(i: u32) -> Splat {
  let reference = sortedRefs[i];
  let page = uPageTable[reference >> 16u];
  let index = page.y + (reference & 65535u);
  let a = streamA[index];
  let c = chunkTable[page.w];
  let linear = transpose(mat3x3(c.x.xyz, c.y.xyz, c.z.xyz));
  return Splat(index, a, streamB[index], linear,
    worldRelative(c, bitcast<vec3<f32>>(a.xyz)), unpack4x8unorm(a.w).rgb * 2.0 - vec3(0.5),
    select(0.0, bitcast<f32>(layerTable[page.x].x), layerTable[page.x].y != 0u));
}

fn localDirection(m: mat3x3<f32>, world: vec3<f32>) -> vec3<f32> {
  let a = cross(m[1], m[2]);
  let b = cross(m[2], m[0]);
  let c = cross(m[0], m[1]);
  let determinant = dot(m[0], a);
  return normalize(vec3(dot(a, world), dot(b, world), dot(c, world))) * sign(determinant);
}

@compute @workgroup_size(256)
fn csProjectSh0(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  resetStats(lane);
  let i = stageIndex(group) * 256u + lane;
  if (i < atomicLoad(&controlAndStats[15])) {
    let s = splatAt(i);
    writeFootprint(i, makeFootprint(s.a, s.b, s.linear, s.world, s.opacity), s.color);
  }
  flushStats(lane);
}

@compute @workgroup_size(256)
fn csProjectSh3(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  resetStats(lane);
  let i = stageIndex(group) * 256u + lane;
  if (i < atomicLoad(&controlAndStats[15])) {
    let s = splatAt(i);
    let footprint = makeFootprint(s.a, s.b, s.linear, s.world, s.opacity);
    var rgb = s.color;
    if (footprint.alpha > 0.0) { rgb += sh(shCoefficients(s.index), localDirection(s.linear, s.world)); }
    writeFootprint(i, footprint, rgb);
  }
  flushStats(lane);
}

@compute @workgroup_size(256)
fn csProjectSh3Split(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  resetStats(lane);
  let i = stageIndex(group) * 256u + lane;
  if (i < atomicLoad(&controlAndStats[15])) {
    let s = splatAt(i);
    let footprint = makeFootprint(s.a, s.b, s.linear, s.world, s.opacity);
    var rgb = s.color;
    if (footprint.alpha > 0.0) { rgb += sh(shSplitCoefficients(s.index), localDirection(s.linear, s.world)); }
    writeFootprint(i, footprint, rgb);
  }
  flushStats(lane);
}
