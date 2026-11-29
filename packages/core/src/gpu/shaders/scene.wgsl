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
@group(0) @binding(1) var<storage, read> chunkTable: array<Chunk>;
@group(0) @binding(2) var<storage, read> instances: array<vec4f>;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
}

const quad = array<vec2f, 6>(
  vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
  vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1),
);

const boxIndices = array<u32, 36>(
  0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6,
  0, 4, 2, 4, 6, 2, 1, 3, 5, 5, 3, 7,
  0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7,
);

fn project(local: vec3f, chunkId: u32) -> vec4f {
  let chunk = chunkTable[chunkId];
  let p = vec4f(local, 1);
  var relative = vec3f(dot(chunk.row0, p), dot(chunk.row1, p), dot(chunk.row2, p));
  if (frame.sceneFlags.x == 2u && frame.sceneFlags.y == 0u) {
    relative -= frame.eyeAndPointSize.xyz;
  }
  return frame.projection * (frame.rotation * vec4f(relative, 1));
}

@vertex
fn vsBoxes(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> VertexOut {
  let entry = instances[index];
  let bits = boxIndices[vertex];
  let corner = vec3f(f32(bits & 1u), f32((bits >> 1u) & 1u), f32((bits >> 2u) & 1u)) * 2 - 1;
  let light = array<f32, 6>(0.52, 0.83, 0.64, 0.92, 0.45, 1);
  let hue = fract(f32(index) * 0.618034);
  let color = mix(vec3f(0.18, 0.62, 0.96), vec3f(0.96, 0.54, 0.23), hue);
  return VertexOut(project(entry.xyz + corner * entry.w, 0), vec4f(color * light[vertex / 6u], 0));
}

@vertex
fn vsPoints(@builtin(vertex_index) vertex: u32) -> VertexOut {
  let point = instances[vertex / 6u];
  let center = project(point.xyz, 0);
  let viewportSize = frame.resolution.zw;
  let viewportScale = viewportSize / frame.resolution.xy;
  let pointPixels = max(frame.eyeAndPointSize.w * viewportScale, vec2f(1));
  let shift = quad[vertex % 6u] * pointPixels / viewportSize * center.w;
  let color = mix(vec3f(0.07, 0.34, 0.63), vec3f(0.39, 0.96, 0.79), clamp(0.5 + point.y * 0.1, 0, 1));
  return VertexOut(center + vec4f(shift, 0, 0), vec4f(color * (0.67 + 0.33 * point.w), 1));
}

@vertex
fn vsDemo(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> VertexOut {
  let corner = quad[vertex];
  if (frame.sceneFlags.x == 3u) {
    let offset = f32(index) * 560;
    let color = select(vec3f(0.17, 0.75, 0.51), vec3f(0.81, 0.26, 0.42), index == 1u);
    let local = vec3f(corner * vec2f(1550, 1060) + vec2f(offset, 0), 0);
    return VertexOut(project(local, index), vec4f(color, 0));
  }

  if (index == 0u) {
    let local = vec3f(corner * 0.0106, -0.0001);
    return VertexOut(project(local, 0), vec4f(0.11, 0.18, 0.25, 0));
  }

  // Each axis has 21 lines spanning -10 mm to +10 mm.
  let line = (index - 1u) % 21u;
  let horizontal = index > 21u;
  let tick = (f32(line) - 10) * 0.001;
  let major = line % 5u == 0u;
  let halfStroke = select(0.00017, 0.00024, major);
  let strip = vec2f(tick + corner.x * halfStroke, corner.y * 0.0102);
  let local = vec3f(select(strip, strip.yx, horizontal), select(0.0, 0.00001, horizontal));
  let color = select(vec3f(0.25, 0.72, 0.96), vec3f(1, 0.75, 0.38), major);
  return VertexOut(project(local, 0), vec4f(color, 0));
}

@fragment
fn fsScene(input: VertexOut) -> @location(0) vec4f {
  return input.color;
}
