@group(0) @binding(4) var<storage, read> keysIn: array<u32>;
@group(0) @binding(5) var<storage, read> refsIn: array<u32>;
@group(0) @binding(6) var<storage, read_write> hist: array<u32>;
@group(0) @binding(7) var<storage, read_write> histSuper: array<u32>;
@group(0) @binding(8) var<storage, read> controlAndStats: array<u32>;
@group(0) @binding(9) var<storage, read> histIn: array<u32>;
@group(0) @binding(10) var<storage, read_write> keysOut: array<u32>;
@group(0) @binding(11) var<storage, read_write> refsOut: array<u32>;

var<workgroup> digitCounts: array<atomic<u32>, 256>;
var<workgroup> localKeys: array<u32, 256>;
var<workgroup> localRefs: array<u32, 256>;
var<workgroup> digitStart: array<u32, 256>;
var<workgroup> ones: array<atomic<u32>, 8>;
var<workgroup> masks: array<u32, 8>;
var<workgroup> sortCount: u32;

fn uniformCount(lane: u32) -> u32 {
  if (lane == 0u) { sortCount = min(uSplat.totalSlots, controlAndStats[15]); }
  return workgroupUniformLoad(&sortCount);
}

fn digit(key: u32) -> u32 { return (key >> uSplat.radixShift) & 255u; }

@compute @workgroup_size(256)
fn csHistogram(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let count = uniformCount(lane);
  let blocks = totalGroups(count, 256u);
  let block = stageIndex(group);
  if (block >= blocks) { return; }
  let i = block * 256u + lane;
  atomicStore(&digitCounts[lane], 0u);
  workgroupBarrier();
  if (i < count) { atomicAdd(&digitCounts[digit(keysIn[i])], 1u); }
  workgroupBarrier();
  hist[lane * blocks + block] = atomicLoad(&digitCounts[lane]);
}

@compute @workgroup_size(256)
fn csScanHist(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let count = totalGroups(uniformCount(lane), 256u) * 256u;
  let tile = stageIndex(group);
  let base = tile * TILE;
  if (base >= count) { return; }
  for (var i = lane; i < TILE; i += 256u) {
    scanData[i] = select(0u, hist[base + i], base + i < count);
  }
  scanTile(lane);
  for (var i = lane; i < TILE; i += 256u) {
    if (base + i < count) { hist[base + i] = scanData[i]; }
  }
  if (lane == 0u) { histSuper[tile] = scanTotal; }
}

@compute @workgroup_size(256)
fn csScanHistSuper(@builtin(local_invocation_index) lane: u32) {
  let tiles = totalGroups(totalGroups(uniformCount(lane), 256u) * 256u, TILE);
  for (var i = lane; i < TILE; i += 256u) {
    scanData[i] = select(0u, histSuper[i], i < tiles);
  }
  scanTile(lane);
  for (var i = lane; i < min(tiles, TILE); i += 256u) { histSuper[i] = scanData[i]; }
  // Scan the second half in the same scratch memory and offset it by the first half's total.
  if (tiles > TILE) {
    let firstTotal = workgroupUniformLoad(&scanTotal);
    for (var i = lane; i < TILE; i += 256u) {
      scanData[i] = select(0u, histSuper[TILE + i], TILE + i < tiles);
    }
    scanTile(lane);
    for (var i = lane; TILE + i < tiles; i += 256u) { histSuper[TILE + i] = firstTotal + scanData[i]; }
  }
}

@compute @workgroup_size(256)
fn csAddHistSuper(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let count = totalGroups(uniformCount(lane), 256u) * 256u;
  let tile = stageIndex(group);
  let base = tile * TILE;
  if (base >= count) { return; }
  let offset = histSuper[tile];
  for (var i = lane; i < TILE; i += 256u) {
    if (base + i < count) { hist[base + i] += offset; }
  }
}

@compute @workgroup_size(256)
fn csScatter(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let count = uniformCount(lane);
  let blocks = totalGroups(count, 256u);
  let block = stageIndex(group);
  if (block >= blocks) { return; }
  let base = block * 256u;
  let i = base + lane;
  // The sentinel belongs to digit 255 and follows every valid 255 at each split.
  localKeys[lane] = select(0xffffffffu, keysIn[i], i < count);
  localRefs[lane] = select(0u, refsIn[i], i < count);
  workgroupBarrier();
  for (var bit = 0u; bit < 8u; bit++) {
    let shift = uSplat.radixShift + bit;
    if (lane < 8u) { atomicStore(&ones[lane], 0u); }
    let key = localKeys[lane];
    let reference = localRefs[lane];
    let isOne = (key >> shift) & 1u;
    let word = lane / 32u;
    workgroupBarrier();
    atomicOr(&ones[word], isOne << (lane % 32u));
    workgroupBarrier();
    if (lane < 8u) { masks[lane] = atomicLoad(&ones[lane]); }
    workgroupBarrier();
    var before = countOneBits(masks[word] & ((1u << (lane % 32u)) - 1u));
    var sum = 0u;
    for (var j = 0u; j < 8u; j++) {
      let n = countOneBits(masks[j]);
      before += select(0u, n, j < word);
      sum += n;
    }
    let destination = select(lane - before, 256u - sum + before, isOne == 1u);
    workgroupBarrier();
    localKeys[destination] = key;
    localRefs[destination] = reference;
    workgroupBarrier();
  }
  let key = localKeys[lane];
  let current = digit(key);
  if (lane == 0u || digit(localKeys[lane - 1u]) != current) { digitStart[current] = lane; }
  workgroupBarrier();
  if (i < count) {
    let outputIndex = histIn[current * blocks + block] + lane - digitStart[current];
    keysOut[outputIndex] = key;
    refsOut[outputIndex] = localRefs[lane];
  }
}
