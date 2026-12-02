import { SplatLayoutConstants } from '../contracts/splat';
import { actualShDegree, arenaByteLimit, MAX_STATIC_SCAN_ELEMENTS, PAGE_ELEMENTS } from '../gpu/arenaAllocator';
import { SPLAT_TILE } from './gpuRadixSort';
import { fail } from './splatFileData';
import { fixedSplatCount, staticSplatAllocationBytes, streamingSplatPageCapacity } from './subPageAllocator';
import { PROJECTED_SPLAT } from './splatPacking';

type Limits = Parameters<typeof arenaByteLimit>[0];
const defaultLimits: Limits = { maxStorageBufferBindingSize: 128 * 1024 ** 2, maxBufferSize: 256 * 1024 ** 2 };

export interface StaticSplatReservation {
  count: number;
  hasSh: boolean;
  chunks: number;
}

interface StaticSplatPlanOptions {
  vramBudgetMb: number;
  trackerBytes?: number;
  splatPipelineBytes?: number;
  limits?: Limits;
  allowSplitSh?: boolean;
  existing?: readonly StaticSplatReservation[];
  pending?: readonly StaticSplatReservation[];
  streaming?: boolean;
  activeStreamingPages?: number;
  maxPreviewSplats?: number;
  arenaPages?: number;
  shPages?: number;
}

export interface StaticSplatPlan extends StaticSplatReservation {
  preview: boolean;
  shDowngraded: boolean;
  plyUpgradeReady?: boolean;
  upgradeNotice?: string;
}

function staticSplatShFits(pages: number, limits: Limits, allowSplitSh: boolean): boolean {
  const cPages = Math.floor(arenaByteLimit(limits) / (PAGE_ELEMENTS * SplatLayoutConstants.streamCSh3StrideBytes));
  return actualShDegree(3, pages, limits) === 3 || (allowSplitSh && pages <= cPages * 2);
}

export function planStaticSplatFileLoad(
  header: { headerCount: number; hasSh: boolean },
  options: StaticSplatPlanOptions,
): StaticSplatPlan {
  const { vramBudgetMb, limits = defaultLimits, existing = [], pending = [], streaming = false } = options;
  const layers = [...existing, ...pending];
  const otherCount = layers.reduce((sum, layer) => sum + layer.count, 0);
  const chunks = layers.reduce((sum, layer) => sum + layer.chunks, 1);
  const existingSh = layers.some(({ hasSh }) => hasSh);
  const availableBytes = Math.round(vramBudgetMb * 1024 ** 2) -
    ((options.trackerBytes ?? 0) - (options.splatPipelineBytes ?? 0));
  const storageBytes = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  const projectedPages = Math.floor(storageBytes / (PAGE_ELEMENTS * PROJECTED_SPLAT.stride));
  let maxPages = Math.min(MAX_STATIC_SCAN_ELEMENTS / PAGE_ELEMENTS, projectedPages);
  if (streaming) {
    const pages = Math.min(options.activeStreamingPages ?? Infinity,
      streamingSplatPageCapacity(fixedSplatCount(vramBudgetMb), limits));
    maxPages = Math.min(maxPages, pages - Math.ceil(pages / 4));
  }

  const hint = options.maxPreviewSplats ?? Infinity;
  const previewLimit = hint >= PAGE_ELEMENTS ? Math.floor(hint / PAGE_ELEMENTS) * PAGE_ELEMENTS : hint;
  const requested = Math.min(header.headerCount, previewLimit);
  const fits = (pages: number, sh: boolean) => {
    if (sh && !staticSplatShFits(pages, limits, streaming || options.allowSplitSh === true)) return false;
    // A logical page crossing a layer or physical page boundary can round up a cull block.
    const blocks = pages * PAGE_ELEMENTS / SPLAT_TILE + (layers.length ? pages + 2 * layers.length : 0);
    return staticSplatAllocationBytes(pages, sh, {
      blocks,
      chunks,
      arenaPages: Math.max(pages, options.arenaPages ?? 0),
      shPages: sh ? Math.max(pages, options.shPages ?? 0) : 0,
    }) <= availableBytes;
  };
  for (let pages = Math.min(maxPages, Math.ceil((otherCount + requested) / PAGE_ELEMENTS));
    pages * PAGE_ELEMENTS > otherCount; pages--) {
    const hasSh = header.hasSh && fits(pages, true);
    if (!hasSh && !fits(pages, existingSh)) continue;
    const count = Math.min(requested, pages * PAGE_ELEMENTS - otherCount);
    if (count <= 0) break;
    return { count, chunks: 1, hasSh, preview: count < header.headerCount, shDowngraded: header.hasSh && !hasSh };
  }
  fail('too_large', 'No space remains for this PLY in the static splat budget.');
}
