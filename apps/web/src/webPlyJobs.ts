import { checkPlyOptimizerQuota, openPlyJobDirectory, plyOptimizerAvailable, PLY_TEMP_ROOT, removePlyJobDirectory,
  setOpfsSessionId, startPlyOptimizerJob, sweepPlySessions,
  type AddLayerSource, type AssetLoadEvent, type CommandResultEvent, type PlyOptimizerProgress, type ViewerController,
} from '@webviewer/core';

export const webPlySessionId = crypto.randomUUID();
let tabSession: Promise<FileSystemDirectoryHandle> | undefined;

export function startWebPlySession(): Promise<FileSystemDirectoryHandle> {
  return tabSession ??= (async () => {
    if (!plyOptimizerAvailable() || !navigator.locks) throw new Error('This browser cannot build full PLY previews.');
    await new Promise<void>((resolve, reject) => {
      void navigator.locks.request('webviewer-ply-session-' + webPlySessionId, async () => {
        resolve();
        await new Promise(() => {});
      }).catch(reject);
    });
    setOpfsSessionId(webPlySessionId);
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(PLY_TEMP_ROOT, { create: true });
    void sweepPlySessions(root, webPlySessionId, navigator.locks).catch(() => {});
    return root;
  })();
}

type Source = Extract<AddLayerSource, { type: 'file' | 'url' }>;
type WaitForCommand = (id: string) => Promise<CommandResultEvent>;
type JobPhase = 'preparing' | 'loading' | 'building' | 'swapping' | 'ready';
interface Job {
  id: string;
  name: string;
  layerId?: string;
  replacementId?: string;
  legacy: boolean;
  phase: JobPhase;
  progress: number;
  controller: AbortController;
}

export type WebPlyJobStatus = Pick<Job, 'id' | 'name' | 'phase' | 'progress'>;

function overallProgress(value: PlyOptimizerProgress): number {
  const ranges: Record<PlyOptimizerProgress['stage'], [number, number]> = {
    read: [0, 15], normalize: [15, 18], index: [18, 34], simplify: [34, 90],
    encode: [90, 97], write: [97, 99], finalize: [99, 99], done: [100, 100],
  };
  const [start, end] = ranges[value.stage];
  return Math.round(start + Math.max(0, Math.min(1, value.fraction)) * (end - start));
}

async function inputSize(source: Source, signal: AbortSignal): Promise<number> {
  if (source.type === 'file') return source.file.size;
  const response = await fetch(source.url, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  const encoding = response.headers.get('Content-Encoding');
  const bytes = Number(response.headers.get('Content-Length'));
  if (!response.ok || (encoding && encoding !== 'identity') || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error('Full PLY optimization needs the uncompressed input size.');
  }
  return bytes;
}

export class WebPlyJobStore {
  private readonly jobs = new Map<string, Job>();

  statuses(): WebPlyJobStatus[] {
    return [...this.jobs.values()].filter((job) => job.phase === 'building' || job.phase === 'swapping')
      .map(({ id, name, phase, progress }) => ({ id, name, phase, progress }));
  }

  private async remove(job: Job): Promise<void> {
    this.jobs.delete(job.id);
    await removePlyJobDirectory(webPlySessionId, job.id).catch(() => {});
  }

  cancel(id: string, viewer: ViewerController): void {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.layerId && job.replacementId) viewer.dispatch({
      type: 'cancelLayerReplacement', id: job.layerId, replacementCommandId: job.replacementId,
    });
    job.controller.abort();
    if (job.phase === 'ready') void this.remove(job);
  }

  removeMissingLayers(ids: ReadonlySet<string>, viewer: ViewerController): boolean {
    let changed = false;
    for (const job of this.jobs.values()) {
      if (!job.layerId || ids.has(job.layerId) || job.controller.signal.aborted) continue;
      this.cancel(job.id, viewer);
      changed = true;
    }
    return changed;
  }

  async clear(viewer: ViewerController): Promise<void> {
    for (const id of this.jobs.keys()) this.cancel(id, viewer);
    try {
      const root = await tabSession;
      await root?.removeEntry(webPlySessionId, { recursive: true });
    } catch { /* The next unlocked startup sweep handles busy entries. */ }
  }

  async load(viewer: ViewerController, source: Source, name: string, legacy: boolean, waitForCommand: WaitForCommand,
    changed: () => void, notice: (message: string) => void): Promise<void> {
    if (legacy) for (const job of this.jobs.values()) if (job.legacy && job.phase !== 'ready') this.cancel(job.id, viewer);
    const job: Job = { id: crypto.randomUUID(), name, legacy, phase: 'preparing', progress: 0, controller: new AbortController() };
    const { signal } = job.controller;
    this.jobs.set(job.id, job);
    let keep = false;
    let scoped = false;
    try {
      let size = 0;
      let preflightError: string | undefined;
      try {
        await startWebPlySession();
        signal.throwIfAborted();
        size = await inputSize(source, signal);
        await checkPlyOptimizerQuota(size, source.type === 'url');
        signal.throwIfAborted();
        await openPlyJobDirectory(webPlySessionId, job.id, true);
        scoped = true;
      } catch (error) {
        signal.throwIfAborted();
        preflightError = error instanceof Error ? error.message : String(error);
      }
      signal.throwIfAborted();
      job.phase = 'loading';
      const commandId = crypto.randomUUID();
      const layerId = legacy ? undefined : crypto.randomUUID();
      const result = waitForCommand(commandId);
      let offAsset = () => {};
      let onAbort = () => {};
      const loaded = new Promise<AssetLoadEvent | undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        offAsset = viewer.onAssetLoad((event) => {
          if (legacy ? event.legacy && event.name === name : event.layerId === layerId) resolve(event);
        });
      });
      let event: AssetLoadEvent | undefined;
      try {
        if (legacy && source.type === 'file') {
          viewer.dispatch({ type: 'setSettings', patch: { scene: 'splats' } });
          viewer.dispatch({ type: 'loadSplatFile', commandId, name, file: source.file, plyJobId: scoped ? job.id : undefined });
          job.layerId = viewer.getSnapshot().layers.at(-1)?.id;
        } else {
          job.layerId = layerId;
          viewer.dispatch({ type: 'addLayer', id: layerId, commandId, kind: 'splats', name, focus: true,
            source: { ...source, plyJobId: scoped ? job.id : undefined } });
        }
        if (!(await result).ok) return;
        if (legacy) for (const previous of this.jobs.values()) if (previous.legacy && previous.phase === 'ready') {
          this.cancel(previous.id, viewer);
        }
        event = await loaded;
      } finally {
        signal.removeEventListener('abort', onAbort);
        offAsset();
      }
      if (!event?.ok || !event.preview || signal.aborted) return;
      if (!scoped || !event.plyUpgradeReady || !event.layerId) {
        if (preflightError) notice(preflightError);
        return;
      }
      job.layerId = event.layerId;
      const file = source.type === 'file' ? source.file instanceof File ? source.file : new File([source.file], source.name) : undefined;
      job.phase = 'building';
      changed();
      const url = await startPlyOptimizerJob({
        sessionId: webPlySessionId, jobId: job.id, file, inputBytes: size, maxShDegree: event.sourceShDegree, signal,
        progress: (progress) => {
          const next = Math.max(job.progress, overallProgress(progress));
          if (next !== job.progress) { job.progress = next; changed(); }
        },
      });
      if (signal.aborted || !viewer.getSnapshot().layers.some((layer) => layer.id === job.layerId)) return;
      const replacementId = crypto.randomUUID();
      job.replacementId = replacementId;
      job.phase = 'swapping';
      changed();
      const replacement = waitForCommand(replacementId);
      viewer.dispatch({ type: 'replaceLayerSource', id: job.layerId, commandId: replacementId,
        source: { type: 'url', url, formatHint: 'streamed-sog' }, name });
      const swapped = await replacement;
      if (!swapped.ok) {
        if (!signal.aborted) notice(swapped.message ?? 'The full PLY upgrade could not be displayed.');
        return;
      }
      keep = true;
      job.phase = 'ready';
      job.replacementId = undefined;
    } catch (error) {
      if (!signal.aborted) notice(error instanceof Error ? error.message : String(error));
    } finally {
      if (!keep && scoped) await this.remove(job);
      else if (!keep) this.jobs.delete(job.id);
      changed();
    }
  }
}
