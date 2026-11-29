export interface WriteSegment {
  buffer: GPUBuffer;
  offset: number;
  data: Uint32Array<ArrayBuffer>;
}

/** Upload slices are byte ranges across consecutive, 4-byte aligned buffer segments. */
export function bufferUpload(queue: GPUQueue, segments: readonly WriteSegment[]) {
  const bytes = segments.reduce((sum, segment) => sum + segment.data.byteLength, 0);
  return {
    bytes,
    write(offset: number, size: number): void {
      for (const segment of segments) {
        if (offset >= segment.data.byteLength) {
          offset -= segment.data.byteLength;
          continue;
        }
        const length = Math.min(size, segment.data.byteLength - offset);
        queue.writeBuffer(segment.buffer, segment.offset + offset, segment.data, offset / 4, length / 4);
        size -= length;
        if (!size) return;
        offset = 0;
      }
    },
  };
}
