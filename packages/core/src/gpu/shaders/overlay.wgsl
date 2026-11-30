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
struct AnnotationInstance {
  a: vec4f,
  b: vec4f,
  color: vec4f,
}
@group(0) @binding(3) var<storage, read> decorations: array<AnnotationInstance>;

struct DecorationVertex {
  @builtin(position) position: vec4f,
  @location(0) coord: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) shape: u32,
}

fn annotationGhost(clip: vec4f) -> f32 {
  let size = vec2i(frame.resolution.zw);
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
  let anchor = vec2i(floor(uv * vec2f(size)));
  let threshold = clip.z / clip.w * 1.0001;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let pixel = anchor + vec2i(x, y);
      if (any(pixel < vec2i(0)) || any(pixel >= size)) { return 1.0; }
      if (textureLoad(depthTexture, pixel, 0) <= threshold) { return 1.0; }
    }
  }
  return 0.35;
}

@vertex
fn vsDecoration(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> DecorationVertex {
  let item = decorations[instance];
  let corner = vec2f(f32(vertex & 1u) * 2.0 - 1.0, f32(vertex >> 1u) * 2.0 - 1.0);
  let a = frame.projection * vec4f(item.a.xyz, 1);
  if (item.a.w == 0.0) {
    let offset = corner * (item.b.w + 1.0) * 2.0 / frame.resolution.xy;
    let position = vec4f(a.xy + offset * a.w, a.zw);
    return DecorationVertex(position, corner * (item.b.w + 1.0) / item.b.w,
      vec4f(item.color.rgb, annotationGhost(a)), 0u);
  }
  let b = frame.projection * vec4f(item.b.xyz, 1);
  let delta = (b.xy / b.w - a.xy / a.w) * frame.resolution.xy;
  let ortho = vec2f(-delta.y, delta.x) * inverseSqrt(max(dot(delta, delta), 1e-8));
  let endpoint = select(a, b, corner.x > 0.0);
  let offset = ortho * corner.y * item.b.w * 2.0 / frame.resolution.xy;
  return DecorationVertex(vec4f(endpoint.xy + offset * endpoint.w, endpoint.zw), corner, item.color, 1u);
}

@fragment
fn fsDecoration(input: DecorationVertex) -> @location(0) vec4f {
  let d = length(input.coord);
  let aa = max(fwidth(d), 0.001);
  if (input.shape == 0u) {
    return vec4f(input.color.rgb, input.color.a * (1.0 - smoothstep(1.0 - aa, 1.0 + aa, d)));
  }
  let size = frame.resolution.zw;
  let pixel = vec2i(clamp(input.position.xy * size / frame.resolution.xy, vec2f(0), size - 1.0));
  let sceneDepth = textureLoad(depthTexture, pixel, 0);
  return vec4f(input.color.rgb, select(1.0, 0.35, sceneDepth > input.position.z * 1.0001));
}
