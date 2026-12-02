import type { AssetLoadErrorCode } from '../api/types';
import { resolvePlyOpfsFile } from '../splat/opfsPly';

export class SceneAssetError extends Error {
  constructor(readonly code: AssetLoadErrorCode, message: string) {
    super(message);
    this.name = 'SceneAssetError';
  }
}

export async function fetchAsset(url: string, signal?: AbortSignal): Promise<Response> {
  try {
    signal?.throwIfAborted();
    if (url.startsWith('opfs:')) {
      const file = await resolvePlyOpfsFile(url);
      signal?.throwIfAborted();
      return new Response(file);
    }
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new SceneAssetError('network', url + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}

export async function boundedResponse(response: Response, limit: number, signal?: AbortSignal): Promise<Blob> {
  if (Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new SceneAssetError('too_large', 'Asset exceeds the byte limit.');
  }
  const reader = response.body?.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    while (reader) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new SceneAssetError('too_large', 'Asset exceeds the byte limit.');
      chunks.push(new Uint8Array(value));
    }
    signal?.throwIfAborted();
    return new Blob(chunks);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SceneAssetError) throw error;
    throw new SceneAssetError('network', String(error));
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

export async function readAssetJson(file: Blob, limit = 64 * 1024 * 1024): Promise<unknown> {
  if (file.size > limit) throw new SceneAssetError('too_large', 'Asset JSON exceeds the byte limit.');
  try {
    return JSON.parse(await file.text()) as unknown;
  } catch (error) {
    if (error instanceof Error && error.name === 'NotReadableError') throw new SceneAssetError('network', error.message);
    throw new SceneAssetError('bad_header', 'Invalid asset JSON.');
  }
}
