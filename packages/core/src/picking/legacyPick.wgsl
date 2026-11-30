@group(1) @binding(0) var<uniform> pick: vec4f;

struct LegacyPickVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) id: vec2u,
}

fn picked(v: VertexOut, id: u32, kind: u32) -> LegacyPickVertex {
  let clip = v.position;
  return LegacyPickVertex(vec4f((clip.xy * pick.xy + clip.w * pick.zw) / 3.0, clip.zw),
    vec2u(id + 1u, (kind << 30u) | (4096u << 16u)));
}

@vertex
fn pickBoxes(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> LegacyPickVertex {
  return picked(vsBoxes(vertex, index), index, 1u);
}

@vertex
fn pickPoints(@builtin(vertex_index) vertex: u32) -> LegacyPickVertex {
  return picked(vsPoints(vertex), vertex / 6u, 2u);
}

@vertex
fn pickDemo(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> LegacyPickVertex {
  return picked(vsDemo(vertex, index), index, 1u);
}

@fragment
fn fsPick(v: LegacyPickVertex) -> @location(0) vec2u {
  return v.id;
}
