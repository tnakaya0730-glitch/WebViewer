import type { AssetLoadErrorCode } from '../api/types';

export class SceneAssetError extends Error {
  constructor(readonly code: AssetLoadErrorCode, message: string) {
    super(message);
    this.name = 'SceneAssetError';
  }
}

export async function fetchAsset(url: string, signal?: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new SceneAssetError('network', url + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}
