export const PLY_TEMP_ROOT = 'webviewer-ply-tmp';
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const entryPattern = /^[A-Za-z0-9_.-]{1,128}$/;
let activeSessionId: string | undefined;

function validateId(id: string): void {
  if (!idPattern.test(id)) throw new Error('Invalid PLY storage identifier.');
}

export function setOpfsSessionId(sessionId: string | undefined): void {
  if (sessionId !== undefined) validateId(sessionId);
  activeSessionId = sessionId;
}

export async function openPlyJobDirectory(sessionId: string, jobId: string, create = false): Promise<FileSystemDirectoryHandle> {
  validateId(sessionId);
  validateId(jobId);
  const root = await navigator.storage.getDirectory();
  const temp = await root.getDirectoryHandle(PLY_TEMP_ROOT, { create });
  const session = await temp.getDirectoryHandle(sessionId, { create });
  return session.getDirectoryHandle(jobId, { create });
}

export function plyJobUrl(sessionId: string, jobId: string): string {
  validateId(sessionId);
  validateId(jobId);
  return `opfs:///${PLY_TEMP_ROOT}/${sessionId}/${jobId}/out/lod-meta.json`;
}

export async function resolvePlyOpfsFile(url: string): Promise<File> {
  // Validate the spelling before URL normalization can consume traversal segments.
  const parts = url.startsWith('opfs:///') ? url.slice(8).split('/') : [];
  if (parts.length < 4 || parts[0] !== PLY_TEMP_ROOT || parts[1] !== activeSessionId ||
      parts.some((part) => part === '.' || part === '..' || !entryPattern.test(part))) {
    throw new Error('OPFS URL is outside the active PLY session.');
  }
  const [, sessionId, jobId, ...names] = parts;
  let directory = await openPlyJobDirectory(sessionId!, jobId!);
  for (const name of names.slice(0, -1)) directory = await directory.getDirectoryHandle(name);
  return (await directory.getFileHandle(names.at(-1)!)).getFile();
}

export async function removePlyJobDirectory(sessionId: string, jobId: string): Promise<void> {
  validateId(sessionId);
  validateId(jobId);
  const root = await navigator.storage.getDirectory();
  try {
    const temp = await root.getDirectoryHandle(PLY_TEMP_ROOT);
    const session = await temp.getDirectoryHandle(sessionId);
    for (let attempt = 0; ; attempt++) {
      try {
        await session.removeEntry(jobId, { recursive: true });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return;
        if (attempt === 7) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(500, 10 * 2 ** attempt)));
      }
    }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
  }
}

export interface PlyJobLocation {
  sessionId: string;
  jobId: string;
}

export interface PlySyncFile {
  getSize(): number;
  read(bytes: Uint8Array, options: { at: number }): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

export function openSyncPlyFile(file: FileSystemFileHandle, mode: 'readwrite' | 'read-only' = 'readwrite'): Promise<PlySyncFile> {
  return (file as unknown as { createSyncAccessHandle(options: { mode: string }): Promise<PlySyncFile> })
    .createSyncAccessHandle({ mode });
}

export async function sweepPlySessions(root: FileSystemDirectoryHandle, sessionId: string, locks: LockManager): Promise<void> {
  const entries = (root as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }).values();
  for await (const entry of entries) {
    if (entry.kind !== 'directory' || entry.name === sessionId || !idPattern.test(entry.name)) continue;
    await locks.request('webviewer-ply-session-' + entry.name, { ifAvailable: true }, async (lock) => {
      if (lock) await root.removeEntry(entry.name, { recursive: true }).catch(() => {});
    });
  }
}
