import { useCallback, useEffect, useRef, useState } from 'react';
import type { BenchmarkConfig, BenchmarkResult, ViewerController } from '@webviewer/core';
import { useLongTaskProbe } from './useLongTaskProbe';
import { dispatchCommand } from '../commands';

export type WebBenchmarkResult = BenchmarkResult & {
  hiddenDuringRun: boolean;
  longTaskSupported: boolean;
  longTaskCount: number | null;
  jsHeapBytes: number | null;
};

type MemoryPerformance = Performance & {
  measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
  memory?: { usedJSHeapSize?: number };
};

export function useBenchmarkProbe(
  viewer: ViewerController | null,
  crossOriginIsolated: boolean,
  onComplete?: (result: WebBenchmarkResult) => void,
) {
  const { start: startLongTaskProbe, finish: finishLongTaskProbe } = useLongTaskProbe();
  const [running, setRunning] = useState(false);
  const [jsHeapBytes, setJsHeapBytes] = useState<number | null>(null);
  const heapRef = useRef<number | null>(null);
  const hiddenRef = useRef(false);
  const visibilityListenerRef = useRef<(() => void) | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const sampleHeap = useCallback(async () => {
    const perf = performance as MemoryPerformance;
    let bytes: number | null = null;
    if (crossOriginIsolated && typeof perf.measureUserAgentSpecificMemory === 'function') {
      try { bytes = (await perf.measureUserAgentSpecificMemory()).bytes; } catch { /* use the engine-specific fallback below */ }
    }
    if (bytes === null && typeof perf.memory?.usedJSHeapSize === 'number') bytes = perf.memory.usedJSHeapSize;
    if (bytes !== null && Number.isFinite(bytes)) {
      heapRef.current = bytes;
      setJsHeapBytes(bytes);
    }
  }, [crossOriginIsolated]);

  const stopRunProbes = useCallback(() => {
    const listener = visibilityListenerRef.current;
    if (listener) document.removeEventListener('visibilitychange', listener);
    visibilityListenerRef.current = null;
  }, []);

  const startBenchmark = useCallback((config: BenchmarkConfig) => {
    if (!viewer) return;
    stopRunProbes();
    hiddenRef.current = document.visibilityState === 'hidden';
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') hiddenRef.current = true;
    };
    visibilityListenerRef.current = onVisibilityChange;
    document.addEventListener('visibilitychange', onVisibilityChange);
    startLongTaskProbe(config.warmupSeconds);
    setRunning(true);
    dispatchCommand(viewer, { type: 'startBenchmark', config });
  }, [startLongTaskProbe, stopRunProbes, viewer]);

  const cancelBenchmark = useCallback(() => {
    if (!viewer) return;
    dispatchCommand(viewer, { type: 'cancelBenchmark' });
    finishLongTaskProbe();
    stopRunProbes();
    setRunning(false);
  }, [finishLongTaskProbe, stopRunProbes, viewer]);

  useEffect(() => {
    if (!viewer) return;
    void sampleHeap();
    const memoryTimer = window.setInterval(() => { void sampleHeap(); }, 15_000);
    const unsubscribe = viewer.onBenchmarkComplete((benchmark) => {
      const longTask = finishLongTaskProbe();
      stopRunProbes();
      setRunning(false);
      const result: WebBenchmarkResult = {
        ...benchmark,
        hiddenDuringRun: hiddenRef.current,
        ...longTask,
        jsHeapBytes: heapRef.current,
      };
      (globalThis as unknown as Record<string, unknown>).__webviewerBenchmark = result;
      console.info('WebViewer benchmark complete', result);
      onCompleteRef.current?.(result);
    });
    return () => {
      window.clearInterval(memoryTimer);
      unsubscribe();
      finishLongTaskProbe();
      stopRunProbes();
    };
  }, [finishLongTaskProbe, sampleHeap, stopRunProbes, viewer]);

  return { startBenchmark, cancelBenchmark, running, jsHeapBytes };
}
