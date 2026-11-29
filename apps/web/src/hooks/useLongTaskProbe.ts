import { useCallback, useRef } from 'react';

export interface LongTaskProbeResult {
  longTaskSupported: boolean;
  longTaskCount: number | null;
}

export function useLongTaskProbe() {
  const observerRef = useRef<PerformanceObserver | null>(null);
  const countRef = useRef<number | null>(null);
  const supportedRef = useRef(false);
  const measureStartRef = useRef(0);

  const finish = useCallback((): LongTaskProbeResult => {
    const observer = observerRef.current;
    if (observer) {
      for (const entry of observer.takeRecords()) {
        if (entry.startTime >= measureStartRef.current && countRef.current !== null) countRef.current++;
      }
      observer.disconnect();
      observerRef.current = null;
    }
    return { longTaskSupported: supportedRef.current, longTaskCount: countRef.current };
  }, []);

  const start = useCallback((warmupSeconds: number) => {
    finish();
    const entryTypes = typeof PerformanceObserver === 'undefined' ? undefined : PerformanceObserver.supportedEntryTypes;
    supportedRef.current = Array.isArray(entryTypes) && entryTypes.includes('longtask');
    countRef.current = supportedRef.current ? 0 : null;
    measureStartRef.current = performance.now() + warmupSeconds * 1000;
    if (!supportedRef.current) return;
    try {
      const observer = new PerformanceObserver((list) => {
        if (countRef.current === null) return;
        for (const entry of list.getEntries()) {
          if (entry.startTime >= measureStartRef.current) countRef.current++;
        }
      });
      observer.observe({ type: 'longtask', buffered: false });
      observerRef.current = observer;
    } catch {
      supportedRef.current = false;
      countRef.current = null;
    }
  }, [finish]);

  return { start, finish };
}
