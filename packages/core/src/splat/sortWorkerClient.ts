export function createSortWorker() {
  if (typeof Worker === 'undefined' || typeof MessageChannel === 'undefined') return null;
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('./splatSort.worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    worker.postMessage(port2, [port2]);
    return { port: port1, dispose: () => { port1.close(); worker?.terminate(); } };
  } catch {
    worker?.terminate();
    return null;
  }
}
