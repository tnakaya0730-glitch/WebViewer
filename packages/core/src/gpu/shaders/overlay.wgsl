struct Frame {
  projection: mat4x4f,
  rotation: mat4x4f,
  eyeAndPointSize: vec4f,
  resolution: vec4f,
  sceneFlags: vec4u,
}

struct Chunk {
  row0: vec4f,
  row1: vec4f,
  row2: vec4f,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var depthTexture: texture_depth_2d;
@group(0) @binding(2) var<storage, read> chunkTable: array<Chunk>;

struct OverlayVertex {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
  @location(1) @interpolate(flat) depthTested: u32,
}

@vertex
fn vsOverlay(@builtin(vertex_index) vertex: u32) -> OverlayVertex {
  if (vertex >= 6u) {
    let reticle = array<vec2f, 4>(vec2f(-5, 0), vec2f(5, 0), vec2f(0, -5), vec2f(0, 5));
    return OverlayVertex(vec4f(reticle[vertex - 6u] * 2 / frame.resolution.xy, 0, 1), vec3f(0.92), 0);
  }
  let axis = vertex / 2u;
  let axisDirections = array<vec3f, 3>(vec3f(1, 0, 0), vec3f(0, 1, 0), vec3f(0, 0, 1));
  let axisColors = array<vec3f, 3>(vec3f(1, 0.36, 0.32), vec3f(0.42, 1, 0.49), vec3f(0.40, 0.65, 1));
  let length = array<f32, 6>(4, 4, 0.005, 360, 4, 4)[frame.sceneFlags.x];
  let local = vec4f(axisDirections[axis] * f32(vertex % 2u) * length, 1);
  let chunk = chunkTable[0];
  var relative = vec3f(dot(chunk.row0, local), dot(chunk.row1, local), dot(chunk.row2, local));
  if (frame.sceneFlags.x == 2u && frame.sceneFlags.y == 0u) {
    relative -= frame.eyeAndPointSize.xyz;
  }
  let clip = frame.projection * (frame.rotation * vec4f(relative, 1));
  return OverlayVertex(clip, axisColors[axis], 1);
}

@fragment
fn fsOverlay(input: OverlayVertex) -> @location(0) vec4f {
  if (input.depthTested == 1u) {
    let viewportSize = frame.resolution.zw;
    let pixel = vec2i(min(input.position.xy * viewportSize / frame.resolution.xy, viewportSize - 1));
    let sceneDepth = textureLoad(depthTexture, pixel, 0);
    // Keep coplanar segments visible within a small relative depth tolerance.
    if (input.position.z + sceneDepth * 0.0000005 < sceneDepth) {
      discard;
    }
  }
  return vec4f(input.color, 1);
}
