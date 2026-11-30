import type { AddLayerSource } from '@webviewer/core';

export type DesktopAssetKind = 'points' | 'mesh' | 'splats';
export type DesktopAssetFormat = 'copc' | 'las' | 'ply' | 'sog' | 'streamed-sog' | 'glb' | '3dtiles';

export interface DesktopAssetHandle {
  sourceId: string;
  mountId?: string;
  name: string;
  sizeBytes: number;
  kind: DesktopAssetKind;
  format: DesktopAssetFormat;
  localUrl?: string;
  canPreviewDirectly: boolean;
  needsOptimization: boolean;
}

export interface DesktopOptimizeProgress {
  jobId: string;
  type: string;
  schemaVersion: number;
  pipeline: 'copc' | 'sog' | 'tiles';
  stage: string;
  done: number;
  total: number;
  fraction: number;
  message?: string;
}

export interface DesktopOptimizeComplete {
  jobId: string;
  replaceLayerId?: string;
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  mount?: DesktopAssetHandle;
  report?: {
    type: string;
    schemaVersion: number;
    pipeline: 'copc' | 'sog' | 'tiles';
    inputBytes: number;
    outputBytes: number;
    elapsedMs: number;
    items: number;
    nodes: number;
    maxDepth: number;
    warnings: string[];
  };
}

export interface DesktopJob {
  key: string;
  sourceId: string;
  name?: string;
  replaceLayerId?: string;
  jobId?: string;
  progress?: DesktopOptimizeProgress;
}

type TauriCore = typeof import('@tauri-apps/api/core');
type TauriEvent = typeof import('@tauri-apps/api/event');

export function redactLocalUrls(text: string): string {
  return text.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/m\/[^\s"'<>]+/gi, '[local asset]');
}

async function loadTauriCore(): Promise<TauriCore | null> {
  const runtime = globalThis as { isTauri?: boolean; __TAURI_INTERNALS__?: unknown };
  if (!Boolean(runtime.isTauri || runtime.__TAURI_INTERNALS__)) return null;
  try {
    const api = await import('@tauri-apps/api/core');
    return api.isTauri() ? api : null;
  } catch {
    return null;
  }
}

export async function isDesktopRuntime(): Promise<boolean> {
  return (await loadTauriCore()) !== null;
}

export function sanitizeDisplayName(nameOrUrl: string): string {
  const stripped = redactLocalUrls(nameOrUrl).replace(/\[local asset\]/g, '').trim();
  try {
    const parsed = new URL(stripped);
    return safeDecode(parsed.pathname.split('/').filter(Boolean).pop() ?? parsed.hostname) || 'Local asset';
  } catch {
    return safeDecode(stripped.split(/[\\/]/).filter(Boolean).pop() || 'Local asset');
  }
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value).replace(/[\u0000-\u001f\u007f]/g, ''); } catch { return value.replace(/[\u0000-\u001f\u007f]/g, ''); }
}

export class DesktopJobStore {
  private readonly jobs = new Map<string, DesktopJob>();
  private readonly mounts = new Map<string, string>();
  private readonly removedLayers = new Set<string>();
  private readonly unmatchedCompletions = new Map<string, { event: DesktopOptimizeComplete; receivedAt: number }>();

  registerLayerMount(layerId: string, mountId?: string): void {
    if (mountId) this.mounts.set(layerId, mountId);
    this.removedLayers.delete(layerId);
  }

  mountForLayer(layerId: string): string | undefined {
    return this.mounts.get(layerId);
  }

  layerMountEntries(): Array<[string, string]> {
    return [...this.mounts.entries()];
  }

  setLayerMount(layerId: string, mountId?: string): string | undefined {
    const oldMountId = this.mounts.get(layerId);
    if (mountId) this.mounts.set(layerId, mountId);
    else this.mounts.delete(layerId);
    return oldMountId;
  }

  begin(key: string, sourceId: string, replaceLayerId?: string, name?: string): boolean {
    if (this.jobs.has(key) || (replaceLayerId && (this.removedLayers.has(replaceLayerId) || [...this.jobs.values()].some(job => job.replaceLayerId === replaceLayerId)))) return false;
    this.jobs.set(key, { key, sourceId, replaceLayerId, name });
    return true;
  }

  bindJobId(key: string, jobId: string): DesktopOptimizeComplete | undefined {
    const job = this.jobs.get(key);
    if (!job) return this.takeBufferedCompletion(jobId);
    job.jobId = jobId;
    const buffered = this.takeBufferedCompletion(jobId);
    return buffered;
  }

  updateProgress(progress: DesktopOptimizeProgress): void {
    const job = [...this.jobs.values()].find(candidate => candidate.jobId === progress.jobId);
    if (job) this.jobs.set(job.key, { ...job, progress });
  }

  getByLayer(layerId: string): DesktopJob | undefined {
    return this.jobs.get(layerId);
  }

  getByJobId(jobId: string): DesktopJob | undefined {
    return [...this.jobs.values()].find(job => job.jobId === jobId);
  }

  all(): DesktopJob[] {
    return [...this.jobs.values()];
  }

  removeLayer(layerId: string): string | undefined {
    this.removedLayers.add(layerId);
    const job = this.jobs.get(layerId);
    this.jobs.delete(layerId);
    this.mounts.delete(layerId);
    return job?.jobId;
  }

  acceptCompletion(jobId: string, existingLayerIds: ReadonlySet<string>): DesktopJob | undefined {
    const job = this.getByJobId(jobId);
    if (!job) return undefined;
    if (job.replaceLayerId && (!existingLayerIds.has(job.replaceLayerId) || this.removedLayers.has(job.replaceLayerId))) {
      this.jobs.delete(job.key);
      return undefined;
    }
    this.jobs.delete(job.key);
    return job;
  }

  bufferCompletion(event: DesktopOptimizeComplete): boolean {
    if (![...this.jobs.values()].some(job => !job.jobId)) return false;
    this.cleanupBufferedCompletions();
    this.unmatchedCompletions.delete(event.jobId);
    this.unmatchedCompletions.set(event.jobId, { event, receivedAt: Date.now() });
    while (this.unmatchedCompletions.size > 32) {
      const oldest = this.unmatchedCompletions.keys().next().value;
      if (oldest === undefined) break;
      this.unmatchedCompletions.delete(oldest);
    }
    return true;
  }

  private takeBufferedCompletion(jobId: string): DesktopOptimizeComplete | undefined {
    this.cleanupBufferedCompletions();
    const buffered = this.unmatchedCompletions.get(jobId);
    this.unmatchedCompletions.delete(jobId);
    return buffered?.event;
  }

  private cleanupBufferedCompletions(): void {
    const cutoff = Date.now() - 60_000;
    for (const [jobId, buffered] of this.unmatchedCompletions) {
      if (buffered.receivedAt < cutoff) this.unmatchedCompletions.delete(jobId);
    }
  }

  discard(jobId: string): void {
    const job = this.jobs.get(jobId) ?? this.getByJobId(jobId);
    if (job) this.jobs.delete(job.key);
  }
}

export async function desktopPickFile(): Promise<DesktopAssetHandle | null> {
  const api = await loadTauriCore();
  return api ? api.invoke<DesktopAssetHandle | null>('desktop_pick_file') : null;
}

export async function desktopStartOptimize(
  sourceId: string,
  mode: string | undefined,
  replaceLayerId: string | undefined,
  onProgress: (progress: DesktopOptimizeProgress) => void,
): Promise<{ jobId: string } | null> {
  const api = await loadTauriCore();
  if (!api) return null;
  const channel = new api.Channel<DesktopOptimizeProgress>();
  channel.onmessage = onProgress;
  return api.invoke<{ jobId: string }>('desktop_start_optimize', { sourceId, mode, replaceLayerId, onProgress: channel });
}

export async function desktopCancelOptimize(jobId: string): Promise<void> {
  const api = await loadTauriCore();
  if (api) await api.invoke('desktop_cancel_optimize', { jobId });
}

export async function desktopReleaseMount(mountId: string | undefined): Promise<void> {
  if (!mountId) return;
  const api = await loadTauriCore();
  if (api) await api.invoke('desktop_release_mount', { mountId });
}

export async function listenDesktopEvent<T>(eventName: string, handler: (payload: T) => void): Promise<(() => void) | null> {
  const core = await loadTauriCore();
  if (!core) return null;
  const event: TauriEvent = await import('@tauri-apps/api/event');
  return event.listen<T>(eventName, event => handler(event.payload));
}

export function desktopSource(handle: DesktopAssetHandle): AddLayerSource | null {
  if (!handle.localUrl) return null;
  const formatHint = handle.format === 'las' ? undefined : handle.format;
  return { type: 'url', url: handle.localUrl, formatHint };
}
