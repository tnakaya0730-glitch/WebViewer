import type { AssetFormat } from '@webviewer/core';

export type AssetFormatHint = AssetFormat;
export type RecommendedLayerKind = 'points' | 'mesh' | 'splats';

export interface AssetRecommendation {
  kind: RecommendedLayerKind;
  formatHint?: AssetFormatHint;
}

/** Recommend a layer kind and decoder hint from a filename or URL path. */
export function recommendAsset(pathOrUrl: string): AssetRecommendation | null {
  let pathname = pathOrUrl;
  try { pathname = new URL(pathOrUrl).pathname; } catch { /* local filename or URL draft */ }
  const name = pathname.split('/').pop()?.toLowerCase() ?? '';
  if (name.endsWith('.copc.laz')) return { kind: 'points', formatHint: 'copc' };
  if (name.endsWith('.las') || name.endsWith('.laz')) return { kind: 'points' };
  if (name.endsWith('.ply')) return { kind: 'splats', formatHint: 'ply' };
  if (name.endsWith('.spz')) return { kind: 'splats', formatHint: 'spz' };
  if (name.endsWith('.sog')) return { kind: 'splats', formatHint: 'sog' };
  if (name === 'meta.json') return { kind: 'splats', formatHint: 'sog' };
  if (name === 'lod-meta.json') return { kind: 'splats', formatHint: 'streamed-sog' };
  if (name === 'tileset.json') return { kind: 'mesh', formatHint: '3dtiles' };
  if (name.endsWith('.glb')) return { kind: 'mesh', formatHint: 'glb' };
  // Core performs content sniffing for other JSON URLs.
  if (name.endsWith('.json')) return { kind: 'mesh' };
  return null;
}
