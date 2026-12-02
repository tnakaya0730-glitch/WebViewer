import { openPlyJobDirectory } from './opfsPly';
import { ENCODER_PENDING, ENCODER_STATUS, type OptimizerReply, type OptimizerRequest } from './plyOptimizerProtocol';
import { runPlyWasi } from './wasiShim';

const send = (result: OptimizerReply) => self.postMessage(result);
const validTaskPath = /^\/job\/scratch\/webviewer-opt\.scratch-\d+-\d+\/jobs\/\d+\.bin$/;
const validChunkName = /^lod\d+_\d+$/;

function checkTask(path: string, name: string) {
  if (!validTaskPath.test(path) || !validChunkName.test(name)) throw new Error('Invalid optimizer chunk task.');
}

function waitForEncoders(control: Int32Array<SharedArrayBuffer>, limit: number): void {
  const deadline = performance.now() + 120_000;
  for (;;) {
    if (Atomics.load(control, ENCODER_STATUS)) throw new Error('Encoder pool stopped.');
    const pending = Atomics.load(control, ENCODER_PENDING);
    if (pending <= limit) return;
    if (performance.now() >= deadline) throw new Error('Encoder pool did not respond.');
    Atomics.wait(control, ENCODER_PENDING, pending, 250);
  }
}

async function execute(request: OptimizerRequest): Promise<void> {
  const { module, sessionId, jobId } = request;
  const root = await openPlyJobDirectory(sessionId, jobId);
  let failure: string | undefined;
  const stderr = (line: string) => {
    try {
      const event = JSON.parse(line);
      if (event.type === 'progress') send({ type: 'progress', progress: event });
      else failure = event.message ?? line;
    } catch { failure = line; }
  };
  try {
    if (request.type === 'encode') {
      const { path, name } = request.task;
      checkTask(path, name);
      await runPlyWasi(module, { root, args: ['webviewer-opt', 'encode-chunk', path, '/job/out/' + name], stderr });
      const parts = path.slice('/job/'.length).split('/');
      let dir = root;
      for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
      await dir.removeEntry(parts.at(-1)!);
    } else {
      const { file, encoderCount, control, maxShDegree } = request;
      const args = ['webviewer-opt', 'sog', '/in.ply', '-o', '/job/out', '--mode', 'streamed',
        '--no-atomic-publish', '--browser-budget', '--progress', 'json', '--temp-dir', '/job/scratch',
        '--memory-budget-mb', maxShDegree >= 3 ? '768' : '512', '--max-file-splats', '65536',
        '--min-node-splats', '8192', '--external-encoders', String(encoderCount)];
      await runPlyWasi(module, { root, input: file, args, stderr, control: control && ((line) => {
        if (line === 'drain') { waitForEncoders(control, 0); return; }
        const [path = '', name = ''] = line.split('\t');
        checkTask(path, name);
        waitForEncoders(control, encoderCount - 1);
        Atomics.add(control, ENCODER_PENDING, 1);
        send({ type: 'encode', task: { path, name } });
      }) });
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'QuotaExceededError') throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(failure ?? reason, { cause: error });
  }
  send({ type: 'done' });
}

self.onmessage = ({ data }: MessageEvent<OptimizerRequest>) => {
  void execute(data).catch((error: unknown) => send({
    type: 'error', message: error instanceof Error ? error.message : String(error),
    quota: error instanceof DOMException && error.name === 'QuotaExceededError',
  }));
};
