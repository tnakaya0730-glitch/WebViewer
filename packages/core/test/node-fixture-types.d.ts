declare module 'node:fs/promises' {
  export function readFile(path: URL): Promise<Uint8Array<ArrayBuffer>>;
}
declare module 'node:zlib' {
  export function deflateRawSync(data: Uint8Array): Uint8Array<ArrayBuffer>;
}
declare module 'node:module' {
  export function createRequire(filename: string): (specifier: string) => unknown;
}
