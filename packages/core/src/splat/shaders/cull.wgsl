@group(0) @binding(3) var<uniform> uActivePages: array<vec4<u32>, ACTIVE_PAGE_CAPACITY>;
@group(0) @binding(4) var<storage, read> streamA: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> streamB: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read> chunkTable: array<Chunk>;
@group(0) @binding(7) var<storage, read_write> visBitmask: array<u32>;
@group(0) @binding(8) var<storage, read_write> blockCounts: array<u32>;
@group(0) @binding(9) var<storage, read> maskIn: array<u32>;
@group(0) @binding(10) var<storage, read> blockOffsets: array<u32>;
@group(0) @binding(11) var<storage, read_write> controlAndStats: array<atomic<u32>>;
@group(0) @binding(12) var<storage, read_write> keysA: array<u32>;
@group(0) @binding(13) var<storage, read_write> refsA: array<u32>;

var<workgroup> votes: array<atomic<u32>, 8>;

fn activePage(i: u32) -> u32 { return uActivePages[i].x; }
fn activeBlock(i: u32) -> u32 { return uActivePages[i].y; }

fn chunkLinearMaxScale(chunk: Chunk) -> f32 {
  // The max absolute row sum of A^T A bounds its largest eigenvalue, including under shear.
  let x = vec3(chunk.x.x, chunk.y.x, chunk.z.x);
  let y = vec3(chunk.x.y, chunk.y.y, chunk.z.y);
  let z = vec3(chunk.x.z, chunk.y.z, chunk.z.z);
  let xy = abs(dot3(x, y));
  let xz = abs(dot3(x, z));
  let yz = abs(dot3(y, z));
  return sqrt(max(dot3(x, x) + xy + xz, max(dot3(y, y) + xy + yz, dot3(z, z) + xz + yz)));
}

fn intersectsSidePlanes(p: vec3<f32>, chunk: Chunk, index: u32) -> bool {
  let tanHalfFov = uFrame.tanHalfFov;
  let extent = -p.z * (tanHalfFov * uSplat.guardband);
  if (all(abs(p.xy) <= extent)) { return true; }
  let b = streamB[index];
  let scaleXY = unpack2x16float(b.y);
  let logScale = max(max(scaleXY.x, scaleXY.y), unpack2x16float(b.z).x);
  let worldRadius = (MAX_SPLAT_CUTOFF * exp(clamp(logScale, -40.0, 20.0))) * chunkLinearMaxScale(chunk);
  let filterRadius = ((MAX_SPLAT_CUTOFF * sqrt(0.3)) * -p.z) / min(uFrame.focal.x, uFrame.focal.y);
  let radius = worldRadius + filterRadius;
  return all(abs(p.xy) <= extent + radius * sqrt(1.0 + tanHalfFov * tanHalfFov));
}

@compute @workgroup_size(256)
fn csCullCount(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let page = uPageTable[activePage(group.y)];
  let block = activeBlock(group.y) + group.x;
  let local = group.x * 256u + lane;
  if (group.x * 256u >= page.z) { return; }
  if (lane < 8u) { atomicStore(&votes[lane], 0u); }
  workgroupBarrier();
  if (local < page.z && layerTable[page.x].y != 0u) {
    let index = page.y + local;
    let a = streamA[index];
    let chunk = chunkTable[page.w];
    let p = cameraRelative(worldRelative(chunk, bitcast<vec3<f32>>(a.xyz)));
    if (a.w >> 24u != 0u && -p.z > uFrame.near && intersectsSidePlanes(p, chunk, index)) {
      atomicOr(&votes[lane / 32u], 1u << (lane % 32u));
    }
  }
  workgroupBarrier();
  if (lane < 8u) { visBitmask[block * 8u + lane] = atomicLoad(&votes[lane]); }
  if (lane == 0u) {
    var count = 0u;
    for (var word = 0u; word < 8u; word++) { count += countOneBits(atomicLoad(&votes[word])); }
    blockCounts[block] = count;
  }
}

fn distanceKey(p: vec3<f32>) -> u32 {
  var mask = 0xffffffffu;
  if (uSplat.keyBits < 32u) { mask = (1u << uSplat.keyBits) - 1u; }
  let t = clamp((log2(max(dot3(p, p), 1e-12)) - uSplat.keyL0) /
    max(uSplat.keyL1 - uSplat.keyL0, 1e-6), 0.0, 1.0);
  // Conversion saturates in WGSL when the f32 32-bit mask rounds to 2^32.
  return mask - u32(round(t * f32(mask)));
}

@compute @workgroup_size(256)
fn csCompact(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let slot = activePage(group.y);
  let page = uPageTable[slot];
  if (group.x * 256u >= page.z) { return; }
  let block = activeBlock(group.y) + group.x;
  let word = lane / 32u;
  let mask = maskIn[block * 8u + word];
  let bit = 1u << (lane % 32u);
  if ((mask & bit) == 0u) { return; }
  var offset = blockOffsets[block] + countOneBits(mask & (bit - 1u));
  for (var i = 0u; i < word; i++) { offset += countOneBits(maskIn[block * 8u + i]); }
  if (offset >= atomicLoad(&controlAndStats[15])) { return; }
  let local = group.x * 256u + lane;
  let a = streamA[page.y + local];
  keysA[offset] = distanceKey(cameraRelative(worldRelative(chunkTable[page.w], bitcast<vec3<f32>>(a.xyz))));
  refsA[offset] = (slot << 16u) | local;
}
