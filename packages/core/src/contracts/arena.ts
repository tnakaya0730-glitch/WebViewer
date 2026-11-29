export interface ArenaDescriptor {
  arenaIdx: number;
  stream: string;
  byteSize: number;
  elementStrideBytes: number;
  pageSizeElements: number;
}

export interface PageSlot {
  pageSlot: number;
  arenaIdx: number;
  baseElementOffset: number;
  capacity: number;
}

export interface ChunkDescriptor {
  chunkId: number;
  pageSlots: readonly number[];
  elementCount: number;
}

export interface PageTableEntry {
  arenaIdx: number;
  baseElementOffset: number;
  elementCount: number;
  chunkId: number;
}

export const ArenaLayoutConstants = {
  targetArenaBytes: 256 * 1024 * 1024,
  maxArenasPerStream: 4,
  pageSizeElements: 65_536,
  pageAlignmentBytes: 256,
  pageTableEntryBytes: 16,
  localRefBits: 16,
} as const;
