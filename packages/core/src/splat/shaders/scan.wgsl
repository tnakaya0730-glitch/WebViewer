const TILE = 2048u;
var<workgroup> scanData: array<u32, TILE>;
var<workgroup> scanTotal: u32;

// Blelloch exclusive scan. Each invocation owns eight items in a 2,048-item tile.
fn scanTile(lane: u32) {
  for (var stride = 1u; stride < TILE; stride *= 2u) {
    workgroupBarrier();
    for (var i = (lane + 1u) * stride * 2u - 1u; i < TILE; i += 512u * stride) {
      scanData[i] += scanData[i - stride];
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    scanTotal = scanData[TILE - 1u];
    scanData[TILE - 1u] = 0u;
  }
  for (var stride = TILE / 2u; stride > 0u; stride /= 2u) {
    workgroupBarrier();
    for (var i = (lane + 1u) * stride * 2u - 1u; i < TILE; i += 512u * stride) {
      let left = scanData[i - stride];
      scanData[i - stride] = scanData[i];
      scanData[i] += left;
    }
  }
  workgroupBarrier();
}
