import type { SceneMode, ViewerSettings } from './types';

const presetScales = { performance: 0.5, balanced: 0.75, quality: 1 } as const;
const integratedPresets = {
  performance: { pointBudget: 750_000, splatCount: 250_000, splatSortThrottleHz: 30 },
  balanced: { pointBudget: 1_000_000, splatCount: 500_000, splatSortThrottleHz: 30 },
  quality: { pointBudget: 2_500_000, splatCount: 1_000_000, splatSortThrottleHz: 0 },
} as const;

export function scaleOr(value: unknown, fallback: number): number {
  return value === 0.5 || value === 0.67 || value === 0.75 || value === 1 ? value : fallback;
}

export function sceneOr(value: unknown, fallback: SceneMode): SceneMode {
  return value === 'boxes' || value === 'points' || value === 'jitter' || value === 'zfight' ||
    value === 'splats' || value === 'splats_occluded' || value === 'point_octree' ||
    value === 'city_hlod' || value === 'integrated' ? value : fallback;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function initialSettings(patch: Partial<ViewerSettings>): ViewerSettings {
  return mergeSettings({
    preset: 'balanced',
    splatCount: 1_000_000,
    splatSortBackend: 'gpu',
    splatSortKeyBits: 16,
    splatShDegree: 0,
    splatSortThrottleHz: 0,
    interactingScale: 0.75,
    settledScale: 1,
    dynamicScaleEnabled: true,
    continuous: false,
    scene: 'points',
    pointCount: 1_000_000,
    pointSizePx: 2,
    boxCount: 20_000,
    useRtc: true,
    jitterOffsetMeters: 10_000_000,
    edlEnabled: true,
    edlStrength: 1,
    edlRadiusPx: 1.5,
    vramBudgetMb: 512,
    pointBudget: 1_000_000,
    pointSsePx: 2,
    tileSsePx: 16,
  }, patch);
}

export function mergeSettings(settings: ViewerSettings, patch: Partial<ViewerSettings>): ViewerSettings {
  if (!patch || typeof patch !== 'object') return settings;
  patch = { ...patch };
  const { preset: requestedPreset, jitterOffsetMeters } = patch;
  const preset = requestedPreset === 'performance' || requestedPreset === 'balanced' || requestedPreset === 'quality'
    ? requestedPreset
    : settings.preset;
  const scene = sceneOr(patch.scene, settings.scene);
  const integratedPreset = scene === 'integrated' &&
    (preset !== settings.preset || scene !== settings.scene) ? integratedPresets[preset] : null;
  const presetScale = preset !== settings.preset || integratedPreset ? presetScales[preset] : settings.interactingScale;
  return {
    preset,
    splatCount: Math.round(clamp(patch.splatCount, 100_000, 2_500_000, integratedPreset?.splatCount ?? settings.splatCount)),
    splatSortBackend: patch.splatSortBackend === 'gpu' || patch.splatSortBackend === 'cpu'
      ? patch.splatSortBackend : settings.splatSortBackend,
    splatSortKeyBits: patch.splatSortKeyBits === 16 || patch.splatSortKeyBits === 24 || patch.splatSortKeyBits === 32
      ? patch.splatSortKeyBits : settings.splatSortKeyBits,
    splatShDegree: patch.splatShDegree === 0 || patch.splatShDegree === 3 ? patch.splatShDegree : settings.splatShDegree,
    splatSortThrottleHz: patch.splatSortThrottleHz === 0 || patch.splatSortThrottleHz === 30
      ? patch.splatSortThrottleHz : integratedPreset?.splatSortThrottleHz ?? settings.splatSortThrottleHz,
    interactingScale: scaleOr(patch.interactingScale, presetScale),
    settledScale: scaleOr(patch.settledScale, integratedPreset ? presetScale : settings.settledScale),
    dynamicScaleEnabled: booleanOr(patch.dynamicScaleEnabled, settings.dynamicScaleEnabled),
    continuous: booleanOr(patch.continuous, settings.continuous),
    scene,
    edlEnabled: booleanOr(patch.edlEnabled, settings.edlEnabled),
    edlStrength: clamp(patch.edlStrength, 0, 3, settings.edlStrength),
    edlRadiusPx: clamp(patch.edlRadiusPx, 0.5, 4, settings.edlRadiusPx),
    vramBudgetMb: clamp(patch.vramBudgetMb, 256, 2048, settings.vramBudgetMb),
    pointBudget: Math.round(clamp(patch.pointBudget, 500_000, 3_000_000, integratedPreset?.pointBudget ?? settings.pointBudget)),
    pointSsePx: clamp(patch.pointSsePx, 0.5, 8, settings.pointSsePx),
    tileSsePx: clamp(patch.tileSsePx, 4, 64, settings.tileSsePx),
    pointCount: Math.round(clamp(patch.pointCount, 100_000, 5_000_000, settings.pointCount)),
    pointSizePx: clamp(patch.pointSizePx, 1, 8, settings.pointSizePx),
    boxCount: Math.round(clamp(patch.boxCount, 10_000, 50_000, settings.boxCount)),
    useRtc: booleanOr(patch.useRtc, settings.useRtc),
    jitterOffsetMeters: jitterOffsetMeters === 100_000 || jitterOffsetMeters === 10_000_000
      ? jitterOffsetMeters
      : settings.jitterOffsetMeters,
  };
}
