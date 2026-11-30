import type { DecoderCapabilityEntry, DecoderCapabilities } from '../api/types';
import { SceneAssetError } from '../scene/assetError';

export function decoderCapabilities(): DecoderCapabilities {
  return { laz: { status: 'available' }, draco: { status: 'available' }, meshopt: { status: 'available' },
    sog: { status: 'available' }, ktx2: { status: 'available' } };
}

export async function wasmBytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('HTTP ' + response.status);
  // Supplying bytes to the factory bypasses streaming and works with any MIME type.
  return new Uint8Array(await response.arrayBuffer());
}

export async function initializeDecoder<T>(name: string, initialize: () => Promise<T>,
  report?: (status: DecoderCapabilityEntry) => void): Promise<T> {
  const start = performance.now();
  try {
    const module = await initialize();
    report?.({ status: 'ready', initMs: performance.now() - start });
    return module;
  } catch (error) {
    const message = name + ': ' + (error instanceof Error ? error.message : String(error));
    report?.({ status: 'error', initMs: performance.now() - start, error: message });
    throw new SceneAssetError('decoder_unavailable', message);
  }
}
