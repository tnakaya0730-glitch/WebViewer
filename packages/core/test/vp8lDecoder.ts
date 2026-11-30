// Test-only WebP lossless (VP8L) decoder, independent of the browser and of the Rust encoder.
// https://developers.google.com/speed/webp/docs/webp_lossless_bitstream_specification
// Implements every feature of the format: simple and normal prefix codes, the color cache,
// meta prefix codes, LZ77 backward references and the predictor, color, subtract-green and
// color-indexing transforms. It lets Node tests decode real Rust-encoded SOG planes bit-exactly.

import type { RgbaImage, WebpDecoder } from '../src/splat/webp';

const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const DISTANCE_MAP = [
  0, 1, 1, 0, 1, 1, -1, 1, 0, 2, 2, 0, 1, 2, -1, 2, 2, 1, -2, 1, 2, 2, -2, 2, 0, 3, 3, 0, 1, 3, -1, 3,
  3, 1, -3, 1, 2, 3, -2, 3, 3, 2, -3, 2, 0, 4, 4, 0, 1, 4, -1, 4, 4, 1, -4, 1, 3, 3, -3, 3, 2, 4, -2, 4,
  4, 2, -4, 2, 0, 5, 3, 4, -3, 4, 4, 3, -4, 3, 5, 0, 1, 5, -1, 5, 5, 1, -5, 1, 2, 5, -2, 5, 5, 2, -5, 2,
  4, 4, -4, 4, 3, 5, -3, 5, 5, 3, -5, 3, 0, 6, 6, 0, 1, 6, -1, 6, 6, 1, -6, 1, 2, 6, -2, 6, 6, 2, -6, 2,
  4, 5, -4, 5, 5, 4, -5, 4, 3, 6, -3, 6, 6, 3, -6, 3, 0, 7, 7, 0, 1, 7, -1, 7, 5, 5, -5, 5, 7, 1, -7, 1,
  4, 6, -4, 6, 6, 4, -6, 4, 2, 7, -2, 7, 7, 2, -7, 2, 3, 7, -3, 7, 7, 3, -7, 3, 5, 6, -5, 6, 6, 5, -6, 5,
  8, 0, 4, 7, -4, 7, 7, 4, -7, 4, 8, 1, 8, 2, 6, 6, -6, 6, 8, 3, 5, 7, -5, 7, 7, 5, -7, 5, 8, 4, 6, 7,
  -6, 7, 7, 6, -7, 6, 8, 5, 7, 7, -7, 7, 8, 6, 8, 7,
];

const fail = (message: string): never => { throw new Error('VP8L: ' + message); };

class BitReader {
  private position = 0;
  constructor(private readonly bytes: Uint8Array) {}

  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = this.bytes[this.position >> 3];
      if (byte === undefined) fail('truncated bitstream');
      value |= ((byte! >> (this.position & 7)) & 1) << i;
      this.position++;
    }
    return value >>> 0;
  }
}

/** Canonical prefix code, decoded MSB-first one bit at a time (as in DEFLATE). */
class PrefixCode {
  private readonly counts = new Uint16Array(16);
  private readonly symbols: number[] = [];
  private readonly single: number | null;

  constructor(lengths: ArrayLike<number>) {
    const used: number[] = [];
    for (let symbol = 0; symbol < lengths.length; symbol++) {
      const length = lengths[symbol]!;
      if (length > 15) fail('code length above 15');
      if (length) {
        this.counts[length]!++;
        used.push(symbol);
      }
    }
    if (!used.length) fail('empty prefix code');
    this.single = used.length === 1 ? used[0]! : null;
    for (let length = 1; length < 16; length++) {
      for (let symbol = 0; symbol < lengths.length; symbol++) if (lengths[symbol] === length) this.symbols.push(symbol);
    }
  }

  read(reader: BitReader): number {
    if (this.single !== null) return this.single;
    let code = 0, first = 0, index = 0;
    for (let length = 1; length < 16; length++) {
      code |= reader.bits(1);
      const count = this.counts[length]!;
      if (code - first < count) return this.symbols[index + code - first]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    return fail('invalid prefix code');
  }
}

function readPrefixCode(reader: BitReader, alphabet: number): PrefixCode {
  const lengths = new Uint8Array(alphabet);
  if (reader.bits(1)) {
    const symbols = reader.bits(1) + 1;
    const first = reader.bits(reader.bits(1) ? 8 : 1);
    lengths[first] = 1;
    if (symbols === 2) lengths[reader.bits(8)] = 1;
    return new PrefixCode(lengths);
  }
  const codeLengthLengths = new Uint8Array(19);
  const count = 4 + reader.bits(4);
  for (let i = 0; i < count; i++) codeLengthLengths[CODE_LENGTH_ORDER[i]!] = reader.bits(3);
  const lengthCode = new PrefixCode(codeLengthLengths);
  let maxSymbol = alphabet;
  if (reader.bits(1)) {
    maxSymbol = 2 + reader.bits(2 + 2 * reader.bits(3));
    if (maxSymbol > alphabet) fail('max_symbol exceeds the alphabet');
  }
  let previous = 8;
  for (let symbol = 0; symbol < alphabet && maxSymbol-- > 0;) {
    const code = lengthCode.read(reader);
    if (code < 16) {
      lengths[symbol++] = code;
      if (code) previous = code;
      continue;
    }
    const repeat = code === 16 ? 3 + reader.bits(2) : code === 17 ? 3 + reader.bits(3) : 11 + reader.bits(7);
    if (symbol + repeat > alphabet) fail('code length repeat overflows the alphabet');
    lengths.fill(code === 16 ? previous : 0, symbol, symbol + repeat);
    symbol += repeat;
  }
  return new PrefixCode(lengths);
}

const subsample = (size: number, bits: number) => (size + (1 << bits) - 1) >> bits;

function prefixValue(reader: BitReader, symbol: number): number {
  if (symbol < 4) return symbol + 1;
  const extra = (symbol - 2) >> 1;
  return ((2 + (symbol & 1)) << extra) + reader.bits(extra) + 1;
}

/** Decodes one entropy-coded image of ARGB pixels. Only the main image may use meta prefix codes. */
function decodeEntropyImage(reader: BitReader, width: number, height: number, main: boolean): Uint32Array {
  const hasCache = reader.bits(1) === 1;
  const cacheBits = hasCache ? reader.bits(4) : 0;
  if (hasCache && (cacheBits < 1 || cacheBits > 11)) fail('invalid color cache size');
  const cacheSize = cacheBits ? 1 << cacheBits : 0;
  let groupBits = 0, groupWidth = 1, groupImage: Uint32Array | null = null, groups = 1;
  if (main && reader.bits(1)) {
    groupBits = reader.bits(3) + 2;
    groupWidth = subsample(width, groupBits);
    groupImage = decodeEntropyImage(reader, groupWidth, subsample(height, groupBits), false);
    for (const pixel of groupImage) groups = Math.max(groups, ((pixel >> 8) & 0xffff) + 1);
  }
  const codes: PrefixCode[][] = [];
  for (let g = 0; g < groups; g++) {
    codes.push([256 + 24 + cacheSize, 256, 256, 256, 40].map((alphabet) => readPrefixCode(reader, alphabet)));
  }
  const pixels = new Uint32Array(width * height);
  const cache = new Uint32Array(cacheSize);
  let cached = 0;
  const insert = (end: number) => {
    for (; cached < end; cached++) {
      const color = pixels[cached]!;
      cache[Math.imul(0x1e35a7bd, color) >>> (32 - cacheBits)] = color;
    }
  };
  for (let position = 0; position < pixels.length;) {
    const x = position % width, y = (position / width) | 0;
    const group = groupImage ? codes[(groupImage[(y >> groupBits) * groupWidth + (x >> groupBits)]! >> 8) & 0xffff]! : codes[0]!;
    const symbol = group[0]!.read(reader);
    if (symbol < 256) {
      const red = group[1]!.read(reader), blue = group[2]!.read(reader), alpha = group[3]!.read(reader);
      pixels[position++] = ((alpha << 24) | (red << 16) | (symbol << 8) | blue) >>> 0;
    } else if (symbol < 280) {
      const length = prefixValue(reader, symbol - 256);
      const code = prefixValue(reader, group[4]!.read(reader));
      let distance = code - 120;
      if (code <= 120) {
        distance = DISTANCE_MAP[2 * (code - 1)]! + DISTANCE_MAP[2 * (code - 1) + 1]! * width;
        if (distance < 1) distance = 1;
      }
      if (distance > position || position + length > pixels.length) fail('invalid backward reference');
      for (let i = 0; i < length; i++, position++) pixels[position] = pixels[position - distance]!;
    } else {
      if (!cacheSize || symbol - 280 >= cacheSize) fail('invalid color cache index');
      insert(position);
      pixels[position++] = cache[symbol - 280]!;
    }
    if (cacheSize) insert(position);
  }
  return pixels;
}

const channels = (c: number) => [(c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255, c & 255] as const;
const pack = (a: number, r: number, g: number, b: number) => (((a & 255) << 24) | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255)) >>> 0;
const average = (a: number, b: number) => {
  const x = channels(a), y = channels(b);
  return pack((x[0] + y[0]) >> 1, (x[1] + y[1]) >> 1, (x[2] + y[2]) >> 1, (x[3] + y[3]) >> 1);
};
const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

function predict(mode: number, left: number, top: number, topRight: number, topLeft: number): number {
  switch (mode) {
    case 0: return 0xff000000;
    case 1: return left;
    case 2: return top;
    case 3: return topRight;
    case 4: return topLeft;
    case 5: return average(average(left, topRight), top);
    case 6: return average(left, topLeft);
    case 7: return average(left, top);
    case 8: return average(topLeft, top);
    case 9: return average(top, topRight);
    case 10: return average(average(left, topLeft), average(top, topRight));
    case 11: {
      const l = channels(left), t = channels(top), tl = channels(topLeft);
      let distanceToLeft = 0, distanceToTop = 0;
      for (let i = 0; i < 4; i++) {
        distanceToLeft += Math.abs(t[i]! - tl[i]!);
        distanceToTop += Math.abs(l[i]! - tl[i]!);
      }
      return distanceToLeft < distanceToTop ? left : top;
    }
    case 12: {
      const l = channels(left), t = channels(top), tl = channels(topLeft);
      return pack(clamp(l[0] + t[0] - tl[0]), clamp(l[1] + t[1] - tl[1]), clamp(l[2] + t[2] - tl[2]), clamp(l[3] + t[3] - tl[3]));
    }
    case 13: {
      const a = channels(average(left, top)), tl = channels(topLeft);
      const half = (i: number) => clamp(a[i]! + Math.trunc((a[i]! - tl[i]!) / 2));
      return pack(half(0), half(1), half(2), half(3));
    }
    default: return fail('invalid predictor mode ' + mode);
  }
}

const addPixels = (a: number, b: number) => {
  const x = channels(a), y = channels(b);
  return pack(x[0] + y[0], x[1] + y[1], x[2] + y[2], x[3] + y[3]);
};
const delta = (t: number, c: number) => ((t << 24 >> 24) * (c << 24 >> 24)) >> 5;

type Transform =
  | { kind: 'predictor' | 'color'; bits: number; width: number; data: Uint32Array }
  | { kind: 'green' }
  | { kind: 'index'; bits: number; width: number; table: Uint32Array };

function inverse(transform: Transform, pixels: Uint32Array, height: number): Uint32Array {
  if (transform.kind === 'green') {
    for (let i = 0; i < pixels.length; i++) {
      const [a, r, g, b] = channels(pixels[i]!);
      pixels[i] = pack(a, r + g, g, b + g);
    }
    return pixels;
  }
  const { width } = transform;
  if (transform.kind === 'index') {
    const out = new Uint32Array(width * height);
    const packedWidth = subsample(width, transform.bits);
    const perPixel = 8 >> transform.bits, mask = (1 << perPixel) - 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const packed = (pixels[y * packedWidth + (x >> transform.bits)]! >> 8) & 255;
        const index = (packed >> (perPixel * (x & ((1 << transform.bits) - 1)))) & mask;
        out[y * width + x] = transform.table[index] ?? 0;
      }
    }
    return out;
  }
  const blocks = subsample(width, transform.bits);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const element = transform.data[(y >> transform.bits) * blocks + (x >> transform.bits)]!;
      if (transform.kind === 'color') {
        const [a, r, g, b] = channels(pixels[i]!);
        const greenToRed = element & 255, greenToBlue = (element >> 8) & 255, redToBlue = (element >> 16) & 255;
        const red = (r + delta(greenToRed, g)) & 255;
        pixels[i] = pack(a, red, g, b + delta(greenToBlue, g) + delta(redToBlue, red));
        continue;
      }
      let prediction: number;
      if (x === 0 && y === 0) prediction = 0xff000000;
      else if (y === 0) prediction = pixels[i - 1]!;
      else if (x === 0) prediction = pixels[i - width]!;
      else prediction = predict((element >> 8) & 15, pixels[i - 1]!, pixels[i - width]!, pixels[i - width + 1]!, pixels[i - width - 1]!);
      pixels[i] = addPixels(pixels[i]!, prediction);
    }
  }
  return pixels;
}

/** Decodes a lossless WebP file (simple RIFF/VP8L or extended VP8X container) to RGBA. */
export function decodeVp8l(bytes: Uint8Array): RgbaImage {
  const text = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (text(0) !== 'RIFF' || text(8) !== 'WEBP') fail('not a WebP file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12, chunk: Uint8Array | null = null;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    if (text(at) === 'VP8L') {
      chunk = bytes.subarray(at + 8, at + 8 + size);
      break;
    }
    if (text(at) === 'VP8 ') fail('lossy VP8 data is not lossless');
    at += 8 + size + (size & 1);
  }
  if (!chunk || chunk[0] !== 0x2f) return fail('missing VP8L chunk');
  const reader = new BitReader(chunk.subarray(1));
  const width = reader.bits(14) + 1, height = reader.bits(14) + 1;
  reader.bits(1); // alpha hint
  if (reader.bits(3) !== 0) fail('unknown version');
  const transforms: Transform[] = [];
  const seen = new Set<number>();
  let codedWidth = width;
  while (reader.bits(1)) {
    const type = reader.bits(2);
    if (seen.has(type)) fail('repeated transform');
    seen.add(type);
    if (type === 0 || type === 1) {
      const bits = reader.bits(3) + 2;
      const data = decodeEntropyImage(reader, subsample(codedWidth, bits), subsample(height, bits), false);
      transforms.push({ kind: type === 0 ? 'predictor' : 'color', bits, width: codedWidth, data });
    } else if (type === 2) {
      transforms.push({ kind: 'green' });
    } else {
      const size = reader.bits(8) + 1;
      const table = decodeEntropyImage(reader, size, 1, false);
      for (let i = 1; i < size; i++) table[i] = addPixels(table[i]!, table[i - 1]!);
      const bits = size <= 2 ? 3 : size <= 4 ? 2 : size <= 16 ? 1 : 0;
      transforms.push({ kind: 'index', bits, width: codedWidth, table });
      codedWidth = subsample(codedWidth, bits);
    }
  }
  let pixels = decodeEntropyImage(reader, codedWidth, height, true);
  for (let i = transforms.length - 1; i >= 0; i--) pixels = inverse(transforms[i]!, pixels, height);
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const [a, r, g, b] = channels(pixels[i]!);
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return { width, height, rgba };
}

/** `WebpDecoder` for `decodeSog` / `loadSog` backed by {@link decodeVp8l}. */
export const vp8lWebpDecoder: WebpDecoder = async (blob, width, height) => {
  const image = decodeVp8l(new Uint8Array(await blob.arrayBuffer()));
  if (image.width !== width || image.height !== height) fail('dimensions disagree with the header');
  return image;
};
