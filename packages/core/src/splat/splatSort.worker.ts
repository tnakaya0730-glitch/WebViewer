import { CpuSplatSort, type CpuSortData, type CpuSortRequest, type CpuSortResult } from './cpuSplatSort';

function attach(port: MessagePort): void {
  let generation = 0;
  let sort: CpuSplatSort | null = null;
  let sharedOutput: CpuSortData['sharedOutput'];
  port.onmessage = ({ data }: MessageEvent<CpuSortRequest>) => {
    if (data.type === 'dataset') {
      generation = data.generation;
      sharedOutput = data.data.sharedOutput;
      sort = new CpuSplatSort(data.data);
      return;
    }
    if (data.type === 'clear') {
      if (data.generation >= generation) {
        generation = data.generation;
        sort = null;
        sharedOutput = undefined;
      }
      return;
    }
    if (data.generation !== generation || !sort) return;
    const start = performance.now();
    const sorted = sort.sort(data.view);
    const result: CpuSortResult = {
      generation, frame: data.frame, sortMs: performance.now() - start, count: sorted.length,
    };
    if (sharedOutput) {
      sharedOutput.set(sorted);
      port.postMessage(result);
    } else {
      result.refs = new Uint32Array(sorted);
      port.postMessage(result, [result.refs.buffer]);
    }
  };
}

globalThis.addEventListener('message', ({ data }: MessageEvent<MessagePort>) => attach(data));
