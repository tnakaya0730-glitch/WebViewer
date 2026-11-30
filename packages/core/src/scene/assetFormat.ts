import type { AssetFormat } from '../api/types';
import { SceneAssetError } from './assetError';

export function formatFromName(name: string): AssetFormat | undefined {
  const path = name.split(/[?#]/, 1)[0]!.toLowerCase();
  if (/\.(copc\.laz|las|laz)$/.test(path)) return 'copc';
  if (path.endsWith('.glb')) return 'glb';
  if (path.endsWith('.ply')) return 'ply';
  if (path.endsWith('.spz')) return 'spz';
  if (path.endsWith('.sog')) return 'sog';
}

export function sniffAssetJson(data: unknown): Extract<AssetFormat, '3dtiles' | 'sog' | 'streamed-sog'> {
  const model = data as { asset?: { version?: unknown }; means?: unknown; tree?: unknown; filenames?: unknown } | null;
  if (typeof model?.asset?.version === 'string') return '3dtiles';
  if (model?.means) return 'sog';
  if (model?.tree && Array.isArray(model.filenames)) return 'streamed-sog';
  throw new SceneAssetError('unsupported_format', 'Unrecognized asset JSON format.');
}
