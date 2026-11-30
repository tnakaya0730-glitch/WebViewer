export interface BasisKtx2File {
  isValid(): boolean;
  isHDR(): boolean;
  getFaces(): number;
  getLayers(): number;
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  startTranscoding(): boolean;
  transcodeImage(output: Uint8Array, level: number, layer: number, face: number, format: number,
    flags: number, channel0: number, channel1: number): boolean;
  close(): void;
  delete(): void;
}
export interface BasisModule {
  initializeBasis(): void;
  KTX2File: new (data: Uint8Array) => BasisKtx2File;
  transcoder_texture_format: Record<string, { readonly value: number }>;
}
export default function createBasis(options: { wasmBinary: Uint8Array }): Promise<BasisModule>;
