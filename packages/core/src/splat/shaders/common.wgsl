struct Frame {
  view: mat4x4<f32>,
  viewport: vec2<f32>,
  focal: vec2<f32>,
  tanHalfFov: vec2<f32>,
  near: f32,
  padding: f32,
}

struct SplatSettings {
  pageCount: u32,
  totalSlots: u32,
  keyBits: u32,
  radixShift: u32,
  keyL0: f32,
  keyL1: f32,
  guardband: f32,
  maxRadius: f32,
}

struct Chunk {
  x: vec4<f32>,
  y: vec4<f32>,
  z: vec4<f32>,
}

@group(0) @binding(0) var<uniform> uFrame: Frame;
@group(0) @binding(1) var<uniform> uSplat: SplatSettings;
@group(0) @binding(2) var<uniform> uPageTable: array<vec4<u32>, 4096>;
@group(0) @binding(3) var<uniform> uActivePages: array<vec4<u32>, 1024>;

fn activePage(i: u32) -> u32 { return uActivePages[i].x; }
fn activeBlock(i: u32) -> u32 { return uActivePages[i].y; }
fn stageIndex(group: vec3<u32>) -> u32 { return group.y * 65535u + group.x; }
fn totalGroups(n: u32, tile: u32) -> u32 { return (n + tile - 1u) / tile; }

fn dot3(a: vec3<f32>, b: vec3<f32>) -> f32 {
  return (a.x * b.x + a.y * b.y) + a.z * b.z;
}

fn worldRelative(c: Chunk, p: vec3<f32>) -> vec3<f32> {
  return vec3(dot3(c.x.xyz, p) + c.x.w, dot3(c.y.xyz, p) + c.y.w, dot3(c.z.xyz, p) + c.z.w);
}

fn cameraRelative(world: vec3<f32>) -> vec3<f32> {
  let view = transpose(uFrame.view);
  return vec3(dot3(view[0].xyz, world), dot3(view[1].xyz, world), dot3(view[2].xyz, world));
}

@group(0) @binding(14) var<uniform> layerTable: array<vec4u, 256>;
