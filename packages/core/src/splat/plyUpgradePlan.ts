import { PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { fixedSplatCount, streamingSplatAllocationBytes, streamingSplatPageCapacity } from './subPageAllocator';

type Limits = Parameters<typeof streamingSplatPageCapacity>[1];
export const PLY_UPGRADE_PREVIEW_SPLATS = 16 * PAGE_ELEMENTS;
export const staticShareSplats = (pages: number) => (pages - Math.ceil(pages / 4)) * PAGE_ELEMENTS;

export function preflightPlyUpgrade(vramBudgetMb: number, limits: Limits, staticCount: number,
  staticChunks: number, activePages?: number): { bytes: number } | { reason: string } {
  const pages = Math.min(activePages ?? Infinity, streamingSplatPageCapacity(fixedSplatCount(vramBudgetMb), limits));
  if (!pages || staticCount > staticShareSplats(pages)) {
    return { reason: 'Full PLY optimization would reduce another static splat layer. Raise the VRAM budget or remove another static splat layer.' };
  }
  return { bytes: streamingSplatAllocationBytes(pages, staticChunks) };
}

export function plyUpgradeQualityReady(previewSplats: number, quality: {
  residentSplats: number; plannedResidentSplats: number; remainingDetail: boolean;
}): boolean {
  return quality.residentSplats >= Math.min(previewSplats, quality.plannedResidentSplats) || !quality.remainingDetail;
}
