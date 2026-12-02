import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialSettings } from '../src/api/settings';
import { MAX_STATIC_SCAN_ELEMENTS, PAGE_ELEMENTS } from '../src/gpu/arenaAllocator';
import { GpuResourceTracker } from '../src/gpu/resourceTracker';
import { allocate, finish } from '../src/splat/splatFileData';
import { SplatPipeline } from '../src/splat/splatPipeline';
import { planStaticSplatFileLoad } from '../src/splat/staticSplatPlan';
import { fixedSplatCount, staticSplatAllocationBytes, streamingSplatPageCapacity } from '../src/splat/subPageAllocator';

const mib = 1024 ** 2;
const limits = { maxStorageBufferBindingSize: 128 * mib, maxBufferSize: 256 * mib };
const header = { headerCount: 10_000_000, hasSh: true };
afterEach(() => vi.unstubAllGlobals());

describe('static PLY allocation planning', () => {
  it.each([{ count: 2 * PAGE_ELEMENTS, hasSh: false }, { count: PAGE_ELEMENTS + 1, hasSh: true }])(
    'matches bytes tracked from real pipeline allocation with $count rows, SH=$hasSh', async ({ count, hasSh }) => {
      vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, UNIFORM: 8, INDIRECT: 16, MAP_READ: 32 });
      const pipeline = { getBindGroupLayout: () => ({}) };
      const device = {
        limits, pushErrorScope() {}, popErrorScope: async () => null,
        createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
        createComputePipelineAsync: async () => pipeline, createRenderPipelineAsync: async () => pipeline,
        createBuffer: ({ size }: GPUBufferDescriptor) => ({ size, destroy() {} }),
        createBindGroup: () => ({}), queue: { writeBuffer() {} },
      } as unknown as GPUDevice;
      const tracker = new GpuResourceTracker(device);
      const data = allocate(count, Number(hasSh), 'test', true);
      data.count = count;
      data.bounds = { min: [0, 0, 0], max: [1, 1, 1] };
      const splat = await SplatPipeline.create(device, tracker, 'rgba8unorm', 'depth32float', [], null, false, () => {}, null);
      try {
        await splat.prepareStatic(initialSettings({ splatShDegree: hasSh ? 3 : 0 }), finish(data));
        const layout = count % PAGE_ELEMENTS ? { blocks: Math.ceil(count / 256) } : undefined;
        expect(tracker.bytes).toBe(staticSplatAllocationBytes(2, hasSh, layout));
      } finally {
        splat.dispose();
      }
      expect(tracker.bytes).toBe(0);
    },
  );

  it('uses SH0 for a full scan at 512 MiB and keeps SH with adapter limits at 2048 MiB', () => {
    const plan = (vramBudgetMb: number) => planStaticSplatFileLoad(header, { vramBudgetMb, limits, allowSplitSh: true });
    expect(plan(512)).toMatchObject({ count: MAX_STATIC_SCAN_ELEMENTS, hasSh: false, preview: true, shDowngraded: true });
    expect(plan(2048)).toMatchObject({ count: 4_194_304, hasSh: true, preview: true, shDowngraded: false });
    expect(planStaticSplatFileLoad({ headerCount: MAX_STATIC_SCAN_ELEMENTS, hasSh: false }, { vramBudgetMb: 2048 }))
      .toMatchObject({ count: MAX_STATIC_SCAN_ELEMENTS, preview: false, shDowngraded: false });
  });

  it('uses the default 42-page SH limit and keeps SH with a smaller preview hint', () => {
    const plan = (headerCount: number, maxPreviewSplats?: number) =>
      planStaticSplatFileLoad({ ...header, headerCount }, { vramBudgetMb: 2048, limits, maxPreviewSplats });
    expect(plan(42 * PAGE_ELEMENTS).hasSh).toBe(true);
    expect(plan(42 * PAGE_ELEMENTS + 1).hasSh).toBe(false);
    expect(plan(header.headerCount, 1_100_000)).toMatchObject({ count: 1_048_576, hasSh: true, preview: true });
  });

  it('credits the active pipeline and subtracts other tracked allocations', () => {
    const nonSplatBytes = 512 * mib - staticSplatAllocationBytes(2, false);
    const splatPipelineBytes = staticSplatAllocationBytes(1, true);
    const trackerBytes = nonSplatBytes + splatPipelineBytes;
    expect(planStaticSplatFileLoad(header, { vramBudgetMb: 512, trackerBytes, splatPipelineBytes }))
      .toMatchObject({ count: 2 * PAGE_ELEMENTS, hasSh: false });
    expect(planStaticSplatFileLoad(header, { vramBudgetMb: 512, trackerBytes: nonSplatBytes + 1 }))
      .toMatchObject({ count: PAGE_ELEMENTS, hasSh: true });
  });

  it('charges the same shared arena for existing layers and concurrent reservations', () => {
    const old = { count: 30 * PAGE_ELEMENTS + 123, chunks: 1, hasSh: false };
    const reserved = { count: 25 * PAGE_ELEMENTS, chunks: 1, hasSh: false };
    const options = { vramBudgetMb: 2048, existing: [old], pending: [reserved] };
    const plan = planStaticSplatFileLoad(header, options);
    expect(plan.count).toBe(MAX_STATIC_SCAN_ELEMENTS - old.count - reserved.count);
    expect(planStaticSplatFileLoad(header, { ...options, pending: [] }).count).toBe(MAX_STATIC_SCAN_ELEMENTS - old.count);
    expect(() => planStaticSplatFileLoad(header, { ...options, pending: [reserved, plan] })).toThrow(
      expect.objectContaining({ code: 'too_large' }),
    );
    expect(planStaticSplatFileLoad(header, { vramBudgetMb: 512,
      existing: [{ count: 41 * PAGE_ELEMENTS, hasSh: true, chunks: 1 }] }))
      .toMatchObject({ count: PAGE_ELEMENTS, hasSh: true });
  });

  it('reserves one quarter of a streamed SOG arena for streaming and uses smaller active plans', () => {
    const budget = 512;
    const pages = streamingSplatPageCapacity(fixedSplatCount(budget), limits);
    const existing = [{ count: 42, chunks: 1, hasSh: false }];
    const options = { vramBudgetMb: budget, limits, existing, streaming: true };
    expect(planStaticSplatFileLoad(header, options).count).toBe((pages - Math.ceil(pages / 4)) * PAGE_ELEMENTS - 42);
    expect(planStaticSplatFileLoad(header, { ...options, activeStreamingPages: 5 }).count).toBe(3 * PAGE_ELEMENTS - 42);
  });
});
