// Fixture encoder for the literal-only subset of the WebP lossless bitstream.
// https://developers.google.com/speed/webp/docs/webp_lossless_bitstream_specification
export function encodeLosslessWebp(width, height, rgba) {
  const bytes = [];
  let pending = 0, used = 0;
  const bits = (value, count) => {
    for (let i = 0; i < count; i++) {
      pending |= (value >> i & 1) << used++;
      if (used === 8) {
        bytes.push(pending);
        pending = used = 0;
      }
    }
  };
  bits(0x2f, 8);
  bits(width - 1, 14);
  bits(height - 1, 14);
  bits(+rgba.some((value, i) => i % 4 === 3 && value !== 255), 1);
  bits(0, 3); // Version.
  bits(0, 3); // No transforms, color cache, or meta prefix image.
  for (const alphabetSize of [280, 256, 256, 256]) {
    bits(0, 1); // Normal prefix code.
    bits(8, 4); // Twelve code-length entries, ending at code length 8.
    for (const codeLength of [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8]) {
      bits(+(codeLength === 0 || codeLength === 8), 3);
    }
    bits(0, 1); // Use the full alphabet.
    for (let symbol = 0; symbol < alphabetSize; symbol++) bits(+(symbol < 256), 1);
  }
  bits(1, 1); // Distance tree with a lone symbol, unused by literal pixels.
  bits(0, 3);
  for (let i = 0; i < rgba.length; i += 4) {
    for (const channel of [1, 0, 2, 3]) {
      const value = rgba[i + channel];
      for (let bit = 7; bit >= 0; bit--) bits(value >> bit, 1);
    }
  }
  if (used) bytes.push(pending);
  const header = Buffer.alloc(20);
  header.write('RIFF', 0);
  header.writeUInt32LE(12 + bytes.length + (bytes.length & 1), 4);
  header.write('WEBPVP8L', 8);
  header.writeUInt32LE(bytes.length, 16);
  return Buffer.concat([header, Buffer.from(bytes), Buffer.alloc(bytes.length & 1)]);
}
