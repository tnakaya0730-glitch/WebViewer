import type { PlyJobLocation } from './opfsPly';

export interface PlyOptimizerProgress {
  stage: 'read' | 'normalize' | 'index' | 'simplify' | 'encode' | 'write' | 'finalize' | 'done';
  done: number;
  total: number;
  fraction: number;
}

export interface PlyEncoderTask { path: string; name: string }
export type OptimizerRequest = PlyJobLocation & { module: WebAssembly.Module } & (
  | { type: 'build'; file?: File; encoderCount: number; control?: Int32Array<SharedArrayBuffer>; maxShDegree: number }
  | { type: 'encode'; task: PlyEncoderTask }
);
export type OptimizerReply =
  | { type: 'progress'; progress: PlyOptimizerProgress }
  | { type: 'encode'; task: PlyEncoderTask }
  | { type: 'done' }
  | { type: 'error'; message: string; quota: boolean };

export const ENCODER_STATUS = 0;
export const ENCODER_PENDING = 1;
