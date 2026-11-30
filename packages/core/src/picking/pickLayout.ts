const layouts = new WeakMap<GPUDevice, GPUBindGroupLayout>();

export function pickBindGroupLayout(device: GPUDevice): GPUBindGroupLayout {
  let layout = layouts.get(device);
  if (!layout) {
    layout = device.createBindGroupLayout({ entries: [{
      binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
      buffer: { type: 'uniform' },
    }] });
    layouts.set(device, layout);
  }
  return layout;
}
