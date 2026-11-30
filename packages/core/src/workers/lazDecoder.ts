import type { LazChunkDecoder } from '../pointcloud/copcLoader';
import { SceneAssetError } from '../scene/assetError';
import { initializeDecoder, wasmBytes } from './wasm';
import type { DecoderCapabilityEntry } from '../api/types';

interface ChunkDecoder {
  open(format: number, recordLength: number, ptr: number): void;
  getPoint(ptr: number): void;
  delete(): void;
}
interface LazModule {
  HEAPU8: Uint8Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  ChunkDecoder: new () => ChunkDecoder;
}
export type LazModuleFactory = (options: { wasmBinary: Uint8Array }) => Promise<LazModule>;

async function workerFactory(): Promise<LazModuleFactory> {
  const { default: create } = await import('laz-perf/lib/worker/laz-perf.js') as unknown as { default: LazModuleFactory };
  return create;
}

export function createLazDecoder(wasmBinary?: Uint8Array, factory?: LazModuleFactory,
  report?: (entry: DecoderCapabilityEntry) => void): LazChunkDecoder & { ready(): Promise<unknown> } {
  let pending: Promise<LazModule> | undefined;
  const init = () => initializeDecoder('LAZ', async () => {
    const create = factory ?? await workerFactory();
    const binary = wasmBinary ?? await wasmBytes((await import('laz-perf/lib/worker/laz-perf.wasm?url')).default);
    return create({ wasmBinary: binary });
  }, report);
  const ready = () => pending ??= init();
  return {
    ready,
    async decode(compressed, { pointFormat, recordLength }, count, signal) {
      signal?.throwIfAborted();
      const size = count * recordLength;
      if (!Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 * 1024) {
        throw new SceneAssetError('too_large', 'LAZ records exceed 256 MiB.');
      }
      const module = await ready();
      signal?.throwIfAborted();
      const result = new Uint8Array(size);
      let input = 0, output = 0;
      let decoder: ChunkDecoder | undefined;
      try {
        input = module._malloc(compressed.length);
        output = module._malloc(recordLength);
        if (!input || !output) throw new SceneAssetError('too_large', 'LAZ heap allocation failed.');
        module.HEAPU8.set(compressed, input);
        const chunkDecoder = new module.ChunkDecoder();
        decoder = chunkDecoder;
        chunkDecoder.open(pointFormat, recordLength, input);
        for (let i = 0; i < count; i++) {
          chunkDecoder.getPoint(output);
          result.set(module.HEAPU8.subarray(output, output + recordLength), i * recordLength);
        }
        return result;
      } finally {
        try { decoder?.delete(); }
        finally {
          if (output) module._free(output);
          if (input) module._free(input);
        }
      }
    },
  };
}
