// Phase 2B browser E2E: assets built by the Rust optimizer (tools/optimizer `webviewer-opt`,
// committed in test/fixtures/phase2b) rendered and picked in Chrome WebGPU through the render worker.
import { createViewer } from '/src/index.ts';
import { BUILDINGS, CLOUD } from '/test/fixtures/phase2bSources.mjs';

const fixture = (name) => '/test/fixtures/phase2b/' + name;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = (condition, message) => { if (!condition) throw new Error(message); };

async function until(check, description, timeout = 20000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await pause(25);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

/** Source LAS points in viewer space (Z-up LAS -> Y-up viewer: (x, z, -y)). */
async function sourcePoints() {
  const bytes = new Uint8Array(await (await fetch(fixture('sources/cloud.las'))).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const points = [];
  for (let at = 375; at < bytes.length; at += CLOUD.recordLength) {
    const [x, y, z] = [0, 4, 8].map((offset) => view.getInt32(at + offset, true) * CLOUD.scale);
    points.push([x, z, -y]);
  }
  return points;
}

const union = (...boxes) => ({
  min: [0, 1, 2].map((i) => Math.min(...boxes.map((b) => b.min[i]))),
  max: [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i]))),
});

export async function runPhase2b() {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  document.body.append(canvas);
  const viewer = await createViewer({ canvas, hostMode: 'worker', limitsMode: 'default', initialScene: 'city_hlod' });
  const events = new Map();
  let lastError, maxOverlaps = 0, overlapSamples = 0, telemetrySamples = 0;
  viewer.onAssetLoad((event) => {
    events.set(event.layerId, event);
    if (!event.ok) lastError = JSON.stringify(event);
  });
  viewer.onTelemetry((t) => {
    telemetrySamples++;
    if (t.uncapturedErrorCount || t.shaderDiagnostics.length || t.lastError) lastError = JSON.stringify(t.lastError ?? t.shaderDiagnostics);
    if (t.splat?.datasetTotalSplats !== undefined) {
      overlapSamples++;
      maxOverlaps = Math.max(maxOverlaps, t.splat.ancestorDescendantOverlaps ?? Infinity);
    }
  });
  const send = (type, fields = {}) => viewer.dispatch({ type, ...fields });
  const frame = (test, description) => until(() => {
    require(!lastError, lastError);
    const t = viewer.getLatestTelemetry();
    return t && test(t) && t;
  }, description + ' ' + JSON.stringify({ budget: viewer.getLatestTelemetry()?.budget, splat: viewer.getLatestTelemetry()?.splat }));
  const add = async (id, kind, name) => {
    events.delete(id);
    send('addLayer', { id, kind, source: { type: 'url', url: fixture(name) } });
    const event = await until(() => events.get(id), name + ' load event');
    require(event.ok, JSON.stringify(event));
    return event;
  };
  const remove = (id) => send('removeLayer', { id });
  const look = (position, target) => send('cameraFlyTo', { position, target, durationMs: 0 });
  const focus = (box) => send('cameraFocusAabb', { min: box.min, max: box.max });
  const result = {};
  try {
    require(viewer.capabilities.supported && viewer.capabilities.hostModeActual === 'worker',
      viewer.capabilities.reason || 'Chrome WebGPU render worker is unavailable.');
    for (const { id } of viewer.getSnapshot().layers) remove(id);
    send('setSettings', { patch: { splatShDegree: 3, splatSortBackend: 'gpu' } });

    // 1. Rust COPC 1.0: all 5000 points resident and drawn, accurate point picking.
    const copc = await add('copc', 'points', 'cloud.copc.laz');
    require(copc.format === 'copc' && copc.formatVersion === 'copc-1.0' && copc.compression?.[0] === 'laz', JSON.stringify(copc));
    look([0, 20, 20], [0, 0, 0]);
    const drawn = await frame((t) => t.budget?.pointDatasetTotal === CLOUD.count && t.budget.renderedPoints > 0, 'Rust COPC points');
    const points = await sourcePoints();
    // Clump 500 sits exactly at the LAS origin; look straight at it to pick one of its five points.
    look([0, 0.6, 0.6], [0, 0, 0]);
    const pick = await until(async () => {
      const hit = await viewer.pick(0.5, 0.5);
      return hit.hit && hit.kind === 'points' && hit;
    }, 'COPC point pick');
    const nearest = Math.min(...points.map((p) => Math.hypot(...p.map((v, i) => v - pick.worldPosition[i]))));
    require(pick.layerId === 'copc' && nearest < 0.05, 'Inaccurate COPC pick: ' + JSON.stringify({ pick, nearest }));
    result.copc = { renderedPoints: drawn.budget.renderedPoints, pickDistanceM: nearest, pickApproximate: !!pick.approximate };
    remove('copc');
    await frame((t) => !t.budget?.pointDatasetTotal, 'COPC removal');

    // 2. Rust SOG v2 bundle with SH3.
    const sog = await add('sog', 'splats', 'splats.sog');
    require(sog.formatVersion === 'sog-v2' && sog.splatCount === 1000, JSON.stringify(sog));
    focus(sog.bounds);
    const splats = await frame((t) => t.splat?.totalSplats === 1000 && t.splat.actualShDegree === 3 && t.splat.visibleSplats > 0,
      'Rust SOG splats with SH3');
    result.sog = { totalSplats: splats.splat.totalSplats, actualShDegree: splats.splat.actualShDegree, visibleSplats: splats.splat.visibleSplats };
    remove('sog');
    await frame((t) => t.splat === null, 'SOG removal');

    // 3. Rust Streamed SOG: hierarchical REPLACE cutovers on camera distance changes.
    const meta = await (await fetch(fixture('streamed-sog/lod-meta.json'))).json();
    const rootCount = Object.values(meta.tree.lods)[0].count;
    const streamed = await add('streamed', 'splats', 'streamed-sog/lod-meta.json');
    require(streamed.formatVersion === 'streamed-sog-v1', JSON.stringify(streamed));
    const box = streamed.bounds;
    const center = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2);
    const far = () => look([center[0], center[1] + 3000, center[2] + 4000], center);
    const near = () => look([center[0], center[1] + 0.8, center[2] + 1.2], center);
    near();
    const fine = await frame((t) => t.splat?.totalSplats > rootCount && t.splat.actualShDegree === 3 && t.splat.pendingRetirePages === 0,
      'refined Streamed SOG');
    far();
    const coarse = await frame((t) => t.timestamp > fine.timestamp && t.splat?.cutoversTotal > fine.splat.cutoversTotal &&
      t.splat.totalSplats === rootCount && t.splat.pendingRetirePages === 0, 'coarse Streamed SOG root');
    near();
    const refined = await frame((t) => t.timestamp > coarse.timestamp && t.splat?.cutoversTotal > coarse.splat.cutoversTotal &&
      t.splat.totalSplats > rootCount && t.splat.pendingRetirePages === 0, 're-refined Streamed SOG');
    require(overlapSamples > 0 && maxOverlaps === 0, 'Streamed SOG activated overlapping ancestor and descendant nodes.');
    result.streamed = { rootCount, fine: fine.splat.totalSplats, coarse: coarse.splat.totalSplats, refined: refined.splat.totalSplats,
      cutovers: refined.splat.cutoversTotal, maxOverlaps, pendingRetirePages: refined.splat.pendingRetirePages };
    remove('streamed');
    await frame((t) => t.splat === null, 'Streamed SOG removal');

    // 4. Rust nested 3D Tiles: external sub_*.json expansion, textured batched mesh, preserved feature IDs.
    const tiles = await add('tiles', 'mesh', 'tiles/tileset.json');
    require(tiles.format === '3dtiles' && tiles.formatVersion === 'tileset-1.1', JSON.stringify(tiles));
    look([2, 0.5, 3], [2, 0.5, 0]);
    const expanded = await frame((t) => t.budget?.externalTilesetsExpanded > 0 && t.budget.externalTilesetFailures === 0 &&
      t.budget.renderedMeshParts > 0 && t.budget.textureLayersUsed > 0, 'expanded nested Rust tileset');
    // The textured parts above can only come from the shared tiles/textures/<n>.<ext> files: no tile GLB embeds images.
    const glbUris = new Set(), pending = ['tileset.json'];
    while (pending.length) {
      const doc = await (await fetch(fixture('tiles/' + pending.pop()))).json();
      const visit = (tile) => {
        const uri = tile.content?.uri;
        if (uri?.endsWith('.json')) pending.push(uri);
        else if (uri) glbUris.add(uri);
        for (const child of tile.children ?? []) visit(child);
      };
      visit(doc.root);
    }
    const textureUris = new Set();
    let referencingTiles = 0, tileBytes = 0;
    for (const uri of glbUris) {
      const url = new URL(fixture('tiles/' + uri), location.href);
      const glb = new Uint8Array(await (await fetch(url)).arrayBuffer());
      tileBytes += glb.length;
      const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + new DataView(glb.buffer).getUint32(12, true))));
      for (const image of doc.images ?? []) {
        require(/^textures\/\d+\.(png|jpg|webp|ktx2)$/.test(image.uri ?? '') && image.bufferView === undefined,
          'Tile ' + uri + ' embeds or misnames an image: ' + JSON.stringify(image));
        textureUris.add(new URL(image.uri, url).pathname);
      }
      if (doc.images?.length) referencingTiles++;
    }
    let textureBytes = 0;
    for (const path of textureUris) {
      const response = await fetch(path);
      require(response.ok, 'Shared texture ' + path + ' is missing.');
      textureBytes += (await response.arrayBuffer()).byteLength;
    }
    require(textureUris.size === 1 && referencingTiles > 3, 'Expected one texture shared by many tiles: ' +
      JSON.stringify({ textures: [...textureUris], referencingTiles }));
    result.sharedTextures = { files: [...textureUris], referencingTiles, textureBytes, tileBytes,
      embeddedCopiesAvoidedBytes: textureBytes * (referencingTiles - 1) };
    const picks = [];
    for (const building of BUILDINGS.filter(({ x }) => [1, 2, 4].includes(x))) {
      look([building.x, 0.5, 2.5], [building.x, 0.5, 0]);
      const hit = await until(async () => {
        const value = await viewer.pick(0.5, 0.5);
        return value.hit && value.kind === 'mesh' && value.featureKey?.localFeatureId === building.featureId && value;
      }, 'feature pick on building x=' + building.x);
      require(hit.layerId === 'tiles' && Math.abs(hit.worldPosition[0] - building.x) < 0.5 && Math.abs(hit.worldPosition[2] - 0.4) < 0.05,
        'Unexpected tile pick: ' + JSON.stringify(hit));
      picks.push({ x: building.x, localFeatureId: hit.featureKey.localFeatureId, synthesized: building.synthesized, tileUri: hit.featureKey.tileUri });
    }
    result.tiles = { externalTilesetsExpanded: expanded.budget.externalTilesetsExpanded, externalTilesetMaxDepth: expanded.budget.externalTilesetMaxDepth,
      renderedMeshParts: expanded.budget.renderedMeshParts, textureLayersUsed: expanded.budget.textureLayersUsed, picks };

    // 5. All three Rust modalities at once: COPC + Streamed SOG + 3D Tiles.
    const cloud = await add('copc', 'points', 'cloud.copc.laz');
    const lod = await add('streamed', 'splats', 'streamed-sog/lod-meta.json');
    focus(union(cloud.bounds, lod.bounds, { min: [-0.4, 0, -0.4], max: [8.4, 1, 0.4] }));
    const together = await frame((t) => t.budget?.renderedPoints > 0 && t.splat?.totalSplats > 0 && t.budget.renderedMeshParts > 0 &&
      t.splat.pendingRetirePages === 0 && t.uncapturedErrorCount === 0, 'three Rust modalities together');
    await pause(250);
    const settled = viewer.getLatestTelemetry();
    require(!lastError && settled.uncapturedErrorCount === 0 && settled.shaderDiagnostics.length === 0, lastError ?? JSON.stringify(settled));
    require(viewer.capabilities.decoders.laz.status === 'ready' && viewer.capabilities.decoders.sog.status === 'ready',
      JSON.stringify(viewer.capabilities.decoders));
    const verifyAggregate = (telemetry) => {
      const { physicalBytes, vramBudgetBytes } = telemetry.budget;
      require(physicalBytes === telemetry.vram.totalBytes && physicalBytes <= vramBudgetBytes,
        'Invalid aggregate allocation: ' + JSON.stringify({ physicalBytes, vramBudgetBytes, tracked: telemetry.vram.totalBytes }));
    };
    verifyAggregate(together);
    viewer.dispatch({ type: 'setSettings', patch: { vramBudgetMb: 256 } });
    const smaller = await frame((t) => t.budget?.vramBudgetBytes === 256 * 1024 ** 2 && t.budget.renderedPoints > 0 &&
      t.splat?.totalSplats > 0 && t.budget.renderedMeshParts > 0 && t.uncapturedErrorCount === 0, 'mixed streaming at 256 MiB');
    verifyAggregate(smaller);
    result.simultaneous = { renderedPoints: together.budget.renderedPoints, totalSplats: together.splat.totalSplats,
      renderedMeshParts: together.budget.renderedMeshParts, uncapturedErrors: settled.uncapturedErrorCount,
      allocationBytes: together.budget.physicalBytes, allocationBytesAt256MiB: smaller.budget.physicalBytes };
    require(maxOverlaps === 0, 'Streamed SOG overlap in the combined scene.');
    return { ...result, telemetrySamples, uncapturedErrors: 0 };
  } finally {
    viewer.dispose();
    canvas.remove();
  }
}
