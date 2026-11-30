import type { CapabilityReport, LimitsMode, PowerPreferenceMode, RenderHostMode } from '../api/types';
import { selectCompressedTextureFormat } from '../workers/ktx2Decoder';

export interface DeviceOptions {
  hostModeRequested: RenderHostMode;
  hostModeActual: RenderHostMode;
  limitsMode: LimitsMode;
  powerPreference: PowerPreferenceMode;
}

const optionalFeatures: readonly GPUFeatureName[] = [
  'timestamp-query', 'subgroups', 'shader-f16', 'indirect-first-instance', 'texture-compression-bc',
  'texture-compression-etc2', 'texture-compression-astc', 'float32-blendable', 'float32-filterable',
];

const limitNames = [
  'maxTextureDimension1D', 'maxTextureDimension2D', 'maxTextureDimension3D', 'maxTextureArrayLayers',
  'maxBindGroups', 'maxBindGroupsPlusVertexBuffers', 'maxBindingsPerBindGroup',
  'maxDynamicUniformBuffersPerPipelineLayout', 'maxDynamicStorageBuffersPerPipelineLayout',
  'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxStorageBuffersPerShaderStage',
  'maxStorageTexturesPerShaderStage', 'maxUniformBuffersPerShaderStage', 'maxUniformBufferBindingSize',
  'maxStorageBufferBindingSize', 'minUniformBufferOffsetAlignment', 'minStorageBufferOffsetAlignment',
  'maxVertexBuffers', 'maxBufferSize', 'maxVertexAttributes', 'maxVertexBufferArrayStride',
  'maxInterStageShaderVariables', 'maxColorAttachments', 'maxColorAttachmentBytesPerSample',
  'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX',
  'maxComputeWorkgroupSizeY', 'maxComputeWorkgroupSizeZ', 'maxComputeWorkgroupsPerDimension',
] as const satisfies readonly (keyof GPUSupportedLimits)[];

function readLimits(limits: GPUSupportedLimits): Record<string, number> {
  const report: Record<string, number> = {};
  for (const key of limitNames) {
    const value = limits[key];
    if (typeof value === 'number' && Number.isFinite(value)) report[key] = value;
  }
  return report;
}

export function emptyCapabilities(options: DeviceOptions): CapabilityReport {
  return {
    ...options,
    supported: false,
    isFallbackAdapter: false,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    userAgent: globalThis.navigator?.userAgent ?? '',
    adapterInfo: {},
    requestedFeatures: [],
    enabledFeatures: [],
    limits: {},
    timestampQuerySupported: false,
    preferredCanvasFormat: '',
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function requestDevice(
  options: DeviceOptions,
): Promise<{ report: CapabilityReport; device: GPUDevice | null; format: GPUTextureFormat | null }> {
  const report = emptyCapabilities(options);
  try {
    const gpu = globalThis.navigator?.gpu;
    if (!gpu) throw new Error('WebGPU is unavailable.');
    const format = gpu.getPreferredCanvasFormat();
    report.preferredCanvasFormat = format;
    const adapter = await gpu.requestAdapter({
      powerPreference: options.powerPreference === 'low' ? 'low-power' : 'high-performance',
    });
    if (!adapter) throw new Error('No WebGPU adapter was available.');

    const info = adapter.info;
    report.isFallbackAdapter = info?.isFallbackAdapter
      ?? (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter
      ?? false;
    report.adapterInfo = {
      vendor: info?.vendor, architecture: info?.architecture, device: info?.device, description: info?.description,
      subgroupMinSize: info?.subgroupMinSize, subgroupMaxSize: info?.subgroupMaxSize,
      isFallbackAdapter: report.isFallbackAdapter,
    };
    const requiredFeatures = optionalFeatures.filter((feature) => adapter.features.has(feature));
    report.requestedFeatures = requiredFeatures;
    const device = await adapter.requestDevice({
      requiredFeatures,
      requiredLimits: options.limitsMode === 'adapter' ? readLimits(adapter.limits) : {},
    });
    report.enabledFeatures = [...device.features];
    report.compressedTextureFormat = selectCompressedTextureFormat(device.features);
    report.limits = readLimits(device.limits);
    report.timestampQuerySupported = device.features.has('timestamp-query');
    report.supported = true;
    return { report, device, format };
  } catch (error) {
    report.reason = errorMessage(error);
    return { report, device: null, format: null };
  }
}
