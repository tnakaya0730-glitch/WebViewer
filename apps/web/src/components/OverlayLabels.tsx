import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { AnnotationPin, DistanceMeasurement, OverlayProjectionPacket, ViewerController } from '@webviewer/core';

interface OverlayLabelsProps { viewer: ViewerController; annotations: AnnotationPin[]; measurements: DistanceMeasurement[] }
interface LabelEntry { key: string; text: string; color: string }

export const OverlayLabels = memo(function OverlayLabels({ viewer, annotations, measurements }: OverlayLabelsProps) {
  const root = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const packet = useRef<OverlayProjectionPacket | null>(null);
  const size = useRef({ width: 0, height: 0 });
  const labels = useMemo<LabelEntry[]>(() => [
    ...annotations.filter(pin => pin.visible).map(pin => ({ key: `pin:${pin.id}`, text: [pin.label, pin.note].filter(Boolean).join(' | ') || 'Pin', color: pin.color })),
    ...measurements.filter(measurement => measurement.visible).map(measurement => ({ key: `measurement:${measurement.id}`, text: `${measurement.approximate ? '~' : ''}${measurement.distanceM.toFixed(2)} m`, color: '#f4c86a' })),
  ], [annotations, measurements]);
  const keySignature = labels.map(label => label.key).join('|');

  const applyPacket = useCallback((current: OverlayProjectionPacket | null) => {
    if (!current) return;
    for (const node of nodes.current.values()) node.style.display = 'none';
    const { width, height } = size.current;
    const candidates: Array<{ key: string; u: number; v: number; flags: number }> = [];
    for (let i = 0; i < current.keys.length; i++) {
      const key = current.keys[i];
      if (!key) continue;
      candidates.push({ key, u: current.uvFlags[i * 3] ?? 0, v: current.uvFlags[i * 3 + 1] ?? 0, flags: Math.trunc(current.uvFlags[i * 3 + 2] ?? 0) });
    }
    candidates.sort((a, b) => Number((b.flags & 1) !== 0) - Number((a.flags & 1) !== 0));
    let visibleCount = 0;
    for (const candidate of candidates) {
      const node = nodes.current.get(candidate.key);
      if (!node) continue;
      const visible = (candidate.flags & 1) !== 0 && (candidate.flags & 6) === 0 && visibleCount < 200;
      if (visible) visibleCount++;
      node.style.display = visible ? 'block' : 'none';
      node.style.transform = `translate3d(${candidate.u * width + 7}px, ${candidate.v * height - 7}px, 0)`;
    }
  }, []);
  const applyRef = useRef(applyPacket);
  applyRef.current = applyPacket;

  useEffect(() => viewer.onOverlayProjections(next => {
    packet.current = next;
    applyRef.current(next);
  }), [viewer]);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    size.current = { width: element.clientWidth, height: element.clientHeight };
    const observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (!entry) return;
      size.current = { width: entry.contentRect.width, height: entry.contentRect.height };
      applyRef.current(packet.current);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { applyRef.current(packet.current); }, [keySignature]);

  const register = (key: string) => (node: HTMLDivElement | null) => {
    if (node) {
      nodes.current.set(key, node);
      applyRef.current(packet.current);
    } else nodes.current.delete(key);
  };
  return <div className="overlay-labels" ref={root} aria-hidden="true">{labels.map(item => <div key={item.key} className="overlay-label" ref={register(item.key)} style={{ color: item.color, display: 'none' }}>{item.text}</div>)}</div>;
});
