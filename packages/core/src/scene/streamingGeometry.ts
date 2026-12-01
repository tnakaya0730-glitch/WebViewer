import type { Camera64 } from '../camera/camera64';
import type { CopcPage } from '../pointcloud/copcLoader';

export type Vec3 = [number, number, number];
export interface Bounds { min: Vec3; max: Vec3 }
export interface Sphere { center: Vec3; radius: number }
export interface ExternalTilesetContext {
  externalUri: string;
  externalDepth: number;
  ancestorUrls: string[];
  viewerFromWorld: Float64Array<ArrayBuffer>;
  transform: Float64Array<ArrayBuffer>;
  refine: 'add' | 'replace';
  id: string;
  lodLevel: number;
}
export interface LodNode<T> {
  id: string;
  lodLevel: number;
  bounds: Bounds;
  sphere: Sphere;
  error: number;
  content: T | null;
  children: LodNode<T>[];
  refine?: 'add' | 'replace';
  externalState?: 'unexpanded' | 'loading' | 'expanded' | 'failed';
  externalUri?: string;
  externalDepth?: number;
  ancestorUrls?: string[];
  externalContext?: ExternalTilesetContext;
  copcPage?: CopcPage;
  formatVersion?: string;
}

export function boundsFromZUp({ min, max }: Bounds): Bounds {
  return { min: [min[0], min[2], -max[1]], max: [max[0], max[2], -min[1]] };
}

export function boundingSphere({ min, max }: Bounds): Sphere {
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { center, radius: Math.hypot(max[0] - center[0], max[1] - center[1], max[2] - center[2]) };
}

export function screenSpaceError(error: number, sphere: Sphere, position: ArrayLike<number>, near: number, height: number, fovY: number): number {
  const { center, radius } = sphere;
  const distance = Math.max(Math.hypot(center[0] - position[0]!, center[1] - position[1]!, center[2] - position[2]!) - radius, near);
  return error / distance * (height / (2 * Math.tan(fovY / 2)));
}

export function sphereInFrustum(sphere: Sphere, camera: Camera64, aspect: number, extentScale = 1): boolean {
  const view = camera.getViewRotationMatrix();
  const x = sphere.center[0] - camera.position[0]!;
  const y = sphere.center[1] - camera.position[1]!;
  const z = sphere.center[2] - camera.position[2]!;
  const forward = -(view[2]! * x + view[6]! * y + view[10]! * z);
  const vertical = Math.tan(camera.fovYRad / 2) * extentScale;
  const horizontal = vertical * aspect;
  return forward + sphere.radius >= camera.near &&
    Math.abs(view[0]! * x + view[4]! * y + view[8]! * z) <= forward * horizontal + sphere.radius * Math.hypot(1, horizontal) &&
    Math.abs(view[1]! * x + view[5]! * y + view[9]! * z) <= forward * vertical + sphere.radius * Math.hypot(1, vertical);
}
