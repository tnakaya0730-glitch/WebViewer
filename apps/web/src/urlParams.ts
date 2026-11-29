import type { LimitsMode, PowerPreferenceMode, RenderHostMode, SceneMode } from '@webviewer/core';

export interface UrlOptions {
  host: RenderHostMode;
  limits: LimitsMode;
  power: PowerPreferenceMode;
  scene: SceneMode;
  points: number;
  boxes: number;
  pointSize: number;
  scale: number;
  rtc: boolean;
  continuous: boolean;
  bench: boolean;
  warmup: number;
  duration: number;
}

function numberParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function booleanParam(params: URLSearchParams, name: string, fallback: boolean): boolean {
  const value = params.get(name)?.toLowerCase();
  if (value === 'true' || value === '1' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'off') return false;
  return fallback;
}

export function parseUrlOptions(search: string): UrlOptions {
  const params = new URLSearchParams(search);
  const host = params.get('host');
  const limits = params.get('limits');
  const power = params.get('power');
  const scene = params.get('scene');
  const scale = numberParam(params, 'scale', 0.75, 0.5, 1);
  return {
    host: host === 'main' ? 'main' : 'worker',
    limits: limits === 'default' ? 'default' : 'adapter',
    power: power === 'high' ? 'high' : 'low',
    scene: scene === 'boxes' || scene === 'jitter' || scene === 'zfight' ? scene : 'points',
    points: Math.round(numberParam(params, 'points', 1_000_000, 100_000, 5_000_000)),
    boxes: Math.round(numberParam(params, 'boxes', 20_000, 10_000, 50_000)),
    pointSize: numberParam(params, 'pointSize', 2, 1, 8),
    scale: [0.5, 0.67, 0.75, 1].reduce((closest, choice) => Math.abs(choice - scale) < Math.abs(closest - scale) ? choice : closest, 0.75),
    rtc: booleanParam(params, 'rtc', true),
    continuous: booleanParam(params, 'continuous', false),
    bench: params.get('bench') === 'orbit',
    warmup: Math.round(numberParam(params, 'warmup', 3, 0, 60)),
    duration: Math.round(numberParam(params, 'duration', 20, 1, 600)),
  };
}
