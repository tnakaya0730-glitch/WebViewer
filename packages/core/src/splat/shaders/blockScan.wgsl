@group(0) @binding(4) var<storage, read> blockCounts: array<u32>;
@group(0) @binding(5) var<storage, read_write> blockOffsets: array<u32>;
@group(0) @binding(6) var<storage, read_write> superSums: array<u32>;
@group(0) @binding(7) var<storage, read_write> controlAndStats: array<atomic<u32>>;

@compute @workgroup_size(256)
fn csScanBlocks(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let base = group.x * TILE;
  let count = uSplat.totalSlots / 256u;
  for (var i = lane; i < TILE; i += 256u) {
    scanData[i] = select(0u, blockCounts[base + i], base + i < count);
  }
  scanTile(lane);
  for (var i = lane; i < TILE; i += 256u) {
    if (base + i < count) { blockOffsets[base + i] = scanData[i]; }
  }
  if (lane == 0u) { superSums[group.x] = scanTotal; }
}

@compute @workgroup_size(256)
fn csScanSuper(@builtin(local_invocation_index) lane: u32) {
  let count = totalGroups(uSplat.totalSlots / 256u, TILE);
  for (var i = lane; i < TILE; i += 256u) {
    scanData[i] = select(0u, superSums[i], i < count);
  }
  scanTile(lane);
  for (var i = lane; i < count; i += 256u) { superSums[i] = scanData[i]; }
  if (lane == 0u) {
    let n = scanTotal;
    let groups = totalGroups(n, 256u);
    atomicStore(&controlAndStats[0], min(groups, 65535u));
    atomicStore(&controlAndStats[1], totalGroups(groups, 65535u));
    atomicStore(&controlAndStats[2], 1u);
    let tiles = totalGroups(groups * 256u, TILE);
    atomicStore(&controlAndStats[4], min(tiles, 65535u));
    atomicStore(&controlAndStats[5], totalGroups(tiles, 65535u));
    atomicStore(&controlAndStats[6], 1u);
    atomicStore(&controlAndStats[8], 4u);
    atomicStore(&controlAndStats[9], n);
    atomicStore(&controlAndStats[10], 0u);
    atomicStore(&controlAndStats[11], 0u);
    atomicStore(&controlAndStats[15], n);
  }
}

@compute @workgroup_size(256)
fn csAddSuper(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x < uSplat.totalSlots / 256u) {
    blockOffsets[id.x] += superSums[id.x / TILE];
  }
}
