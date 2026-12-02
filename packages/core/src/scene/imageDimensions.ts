import { SceneAssetError } from './assetError';

export function imageDimensions(bytes: Uint8Array, type?: string, maxSide = 8192): [number, number] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const is = (n: number, id: number) => n + 4 <= bytes.length && v.getUint32(n) === id;
  const u24 = (n: number) => bytes[n]! | bytes[n + 1]! << 8 | bytes[n + 2]! << 16;
  let width = 0, height = 0;
  if (bytes.length >= 24 && is(0, 0x89504e47) && is(4, 0x0d0a1a0a) && is(12, 0x49484452) && (!type || type === 'image/png')) {
    width = v.getUint32(16);
    height = v.getUint32(20);
  } else if (bytes.length >= 20 && is(0, 0x52494646) && is(8, 0x57454250) && (!type || type === 'image/webp')) {
    for (let at = 12; at + 8 <= bytes.length;) {
      const size = v.getUint32(at + 4, true), p = at + 8;
      if (p + size > bytes.length) break;
      if (is(at, 0x56503858) && size >= 10) {
        width = 1 + u24(p + 4);
        height = 1 + u24(p + 7);
        break;
      }
      if (is(at, 0x5650384c) && size >= 5 && bytes[p] === 0x2f) {
        const shape = v.getUint32(p + 1, true);
        width = 1 + (shape & 0x3fff);
        height = 1 + (shape >>> 14 & 0x3fff);
        break;
      }
      if (is(at, 0x56503820) && size >= 10 && u24(p + 3) === 0x2a019d) {
        width = v.getUint16(p + 6, true) & 0x3fff;
        height = v.getUint16(p + 8, true) & 0x3fff;
        break;
      }
      at = p + size + (size & 1);
    }
  } else if (bytes.length >= 4 && v.getUint16(0) === 0xffd8 && (!type || type === 'image/jpeg')) {
    for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++]!;
      if (marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) break;
      const size = v.getUint16(i);
      if (size < 2 || i + size > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 8) {
        width = v.getUint16(i + 5);
        height = v.getUint16(i + 3);
        break;
      }
      i += size;
    }
  }
  if (!width || !height) throw new SceneAssetError('bad_header', 'Invalid PNG, JPEG or WebP dimensions.');
  if (width > maxSide || height > maxSide) throw new SceneAssetError('too_large', `Image dimensions exceed ${maxSide} x ${maxSide}.`);
  return [width, height];
}
