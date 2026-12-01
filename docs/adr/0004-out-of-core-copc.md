# ADR 0004: Out-of-Core Billion-Point+ COPC 1.0 Backend & Lazy-Hierarchy Streaming (Rev.2)

- **Status**: Accepted Contract (Rev.2 — incorporates all Claude Opus 5.5 `xhigh` Design Review C1–C5, I1–I8, M1–M11 fixes)
- **Date**: 2026-12-01
- **Scope**: `tools/optimizer` (`optimizer-core`, `optimizer-cli`), `apps/desktop` (`desktop-runtime`), `packages/core` (`pointcloud/copcLoader.ts`, `pointcloud/pointOctree.ts`, `workers/decode.ts`, `scene/streamingScene.ts`, `budget/globalBudgetManager.ts`)

---

## 1. Context & Problem

Real-world airborne LiDAR, MMS, and national-scale DEM datasets routinely contain **100M to 10B+ points**.
Hard-coded low point caps (such as `DEFAULT_MAX_POINTS = 50_000_000` or global `u32` point indices) are unacceptable for a Digital Twin foundation.
Both the **backend conversion pipeline** (`optimizer-core` / `webviewer-opt` / `desktop-runtime`) and the **WebGPU streaming viewer** (`@webviewer/core`) must handle **100M, 1B, and 10B+ points** with bounded memory, crash-safe scratch storage, spec-compliant multi-page COPC 1.0 hierarchy, and lazy on-demand hierarchy streaming.

---

## 2. Backend Contract: Fixed-Memory Out-of-Core COPC 1.0 Builder (`tools/optimizer`)

### 2.1 Memory Budget & Machine-Independent Mode Selection (C3, C4, I7, M11)
- Replace the hard point-count ceiling with a **fixed, machine-independent memory budget**:
  - `CopcOptions.memory_budget_bytes: u64` (CLI `--memory-budget-mb <MB>`, default **`2048` MiB**, enforced minimum floor **`768` MiB** so `bucket_ram_cap >= MAX_NODE_BYTES + overhead`).
  - `CopcOptions.max_points: Option<u64>` defaults to **`None` (unlimited)**; when explicitly provided via `--max-points`, acts only as an optional user safety cap.
  - Move `u32::MAX` and `max_points` checks out of the raw file reader: `u32::MAX` applies **only** to the fast in-memory path; the out-of-core path uses `u64` global counts and local `u32` indices per bucket (supporting 10B–100B+ points).
- **Machine-independent path selection (I7)**:
  - Never query `total_ram` (no `sysinfo` / `fs4` crate, zero new dependencies). Both CLI and `desktop-runtime` default to fixed `2048` MiB (overridable via `--memory-budget-mb`).
  - **Fast In-Memory Path**: selected when `count <= u32::MAX as u64` AND the conservative fast-path peak estimate fits in `memory_budget_bytes`:
    - `fast_peak_bytes = count * (in_record_len + out_record_len + 12 + 12) + T * MAX_NODE_COMPRESS_SCRATCH` (for native PDRF 6/7/8 where `in == out` without extra buffer copy, `in_record_len` is `0` when moved directly).
    - Bit-for-bit identical to Phase 2B (75 golden fixtures remain `drift: 0`).
  - **Out-of-Core Path**: selected otherwise (or when forced via internal test hook `CopcOptions.force_out_of_core` / `bucket_cap_override`, decoupled from the 768 MiB budget floor — C4).
  - Record `mode: "in-memory" | "out-of-core"` in `CopcStats` (and `OptimizeReport.details`; CLI omits `details.mode` on default in-memory runs unless `--json` is passed to preserve Phase 2B golden v1 report parity).
  - Note on thread-count sensitivity: because the fast-path peak estimate includes `T = rayon::current_num_threads()`, inputs near the memory budget boundary may take the in-memory vs out-of-core path on different thread counts; the ADD octree node set and per-node record sequences remain identical, while physical chunk ordering is reproducible per `(memory_budget, thread_count)`.

### 2.2 Exact RAM Budget Formula & Bounded Concurrency (C3)
- Let `T = rayon::current_num_threads().max(1)`.
- Drop the 256 KiB `occupied` voxel bitset **before** recursing into child octants in `Builder::build` so active bitsets never accumulate across depth (`<= T * 256 KiB`).
- Bound concurrent LAZ chunk encoding inside a bucket to `K = clamp(1, T, encode_mem_budget / MAX_SINGLE_NODE_ENCODE_BYTES)` concurrent workers (using a bounded worker pool/channel + bounded reorder buffer streaming each completed chunk directly into the output `BufWriter<File>`, never retaining all compressed chunks of a bucket in a single `Vec<Vec<u8>>`!).
- Process depth-`P` buckets **strictly one bucket at a time** (never multiple buckets simultaneously in RAM).
- Compute `bucket_ram_cap`:
  - `fixed_overhead = 96 MiB` (bufio writers + hierarchy metadata + runtime)
  - `encode_scratch = K * (MAX_GATHER_BYTES + MAX_COMPRESSED_BYTES)` (for typical internal node <= 75 MiB gather + 25 MiB compressed, capped at `MAX_NODE_BYTES = 256 MiB` for depth-31 leaves when `K = 1`)
  - `bucket_ram_cap = max(MAX_NODE_BYTES, (memory_budget_bytes - fixed_overhead - encode_scratch - T * 256 KiB) * out_len / (out_len + 8))`
  - Enforce `bucket_ram_cap >= MAX_NODE_BYTES` (guaranteed by the `768 MiB` minimum budget floor when `K` falls back to `1` for huge nodes).

### 2.3 Crash-Safe Scratch Storage & Disk Preflight (I2, I3, I5, M2)
- Implement a dedicated commit-less RAII `ScratchDir` in `atomic.rs` (NOT `PartialDir`):
  - Default location: beside output (`<output>.scratch-<pid>-<seq>`), or inside `--temp-dir` as a unique child directory `webviewer-opt-scratch-<pid>-<seq>` (never deleting the user's `--temp-dir`).
  - In `desktop-runtime`, scratch lives in a sibling temp path outside the staged output directory — or is explicitly dropped and removed **before** `staging.commit()` so scratch files can never be published into the cache version.
  - **OS-reclaimed bucket handles (zero `unsafe`, std-only)**:
    - On Windows: open bucket temp files with `std::os::windows::fs::OpenOptionsExt::custom_flags(FILE_FLAG_DELETE_ON_CLOSE)` and `attributes(FILE_ATTRIBUTE_TEMPORARY)` (`0x0400_0000` / `0x0000_0100`), keeping one read+write `File` handle open per bucket from Pass 2 until Pass 3 finishes and drops it. Even `TerminateProcess` or power loss reclaims the disk space automatically.
    - On Unix: open read+write `File` and `fs::remove_file(path)` immediately after creation (unlink-after-open).
  - **FD / Handle Bound (I5)**: Always keep simultaneously open scratch handles `<= 128` (`P <= 2` yields at most `64` buckets + `9` top-level nodes = `73` handles, safe even under macOS default `RLIMIT_NOFILE = 256`; recursive skew spills use `+1` level = `8` handles).
  - **Disk Preflight (I3)**: Using Pass-1 exact per-bucket byte counts, preallocate bucket scratch files with `File::set_len(expected_bytes)` (and `rewind()`) before Pass 2 writes. On Windows NTFS this allocates clusters and fails fast on disk-full before Pass 2; on Unix (`ftruncate` sparse files) `ENOSPC` surfaces cleanly as an `Io` error during Pass 2/3 while unlinked scratch files are still automatically reclaimed by the OS.
  - **Desktop Cache Policy (I3)**: Note that `CACHE_CAP = 4 GiB` in `desktop-runtime` continues to protect active mounted versions (`is_mounted`), so a single > 4 GiB optimized COPC output stays safely mounted while older unmounted cache entries are LRU-evicted.
  - **`PartialFile::create()` + `sync_data()` (M2)**: Expose a `BufWriter<File>` creator on `PartialFile` and call `file.sync_data()` before atomic rename commit.

### 2.4 Four-Pass Node-Identical Out-of-Core Algorithm (I1, I4, C4, M1, M3, M4, M5)
Factor out a single deterministic `classify(cube, key, p) -> (voxel_id: usize, octant: usize)` helper shared by BOTH `Builder::build` and Out-of-Core Pass 1 / Pass 2 (strictly level-by-level `p[axis] >= child_min[axis]` comparisons — never direct depth-`P` cell arithmetic!).

- **Pass 1 (`Stage::Read`) — Streaming Bounds, RGB Scale, Return/GPS Stats & Depth `< P` Arrival Simulation**:
  - Stream input LAS/LAZ in `65,536`-record blocks (checking `CancelToken` every block; enable `laz` crate `parallel` feature if available with zero new crates, M4).
  - Sub-pass 1a (Bounds + Metadata): compute exact `count: u64`, `min/max`, `Cube::enclosing`, `gps_min/max`, `by_return[15]`, and whole-file RGB/NIR `max <= 255` scaling check across **ALL colored formats (PDRF 2, 3, 7, 8 — including NIR on PDRF 8, exact parity with `copc.rs`!)** (I4).
  - Sub-pass 1b (Exact Depth `< P` Arrival Simulation — only needed to guarantee exact leaf-capacity parity with in-memory `Builder::build`, I1):
    - Wait: since Bounds are known only after 1a, we can run 1b ONLY if we don't know whether a depth `< P` node has `<= leaf_capacity` arrivals — OR run a fast sequential simulation during 1b using the 9 bitsets (`2.25 MiB`) to get exact per-node arrival counts for depths `0..P-1` and exact per-bucket byte counts for `File::set_len` preallocation (I1 + I3)!
    - For each node at depth `< P`: `is_leaf(node) = (arrivals[node] <= leaf_capacity)`.
    - Compute a 64-bit order-independent multiset checksum (`sum mod 2^64` of per-record hash) for debug/test verification (I8).
- **Pass 2 (`Stage::Index`) — Strictly Sequential Top-Level ADD Filter & Bucket Spooling**:
  - Stream normalized PDRF 6/7/8 records strictly in input file order (decoding/normalization within a 65k block may be parallel, voxel acceptance is strictly sequential in file order, I1).
  - For each record, descend `d = 0..P`:
    - If `is_leaf(node)`: spool record to that node's scratch file (always spooled to disk for deterministic RAM bound, M1).
    - Else if `d < P`: test `occupied[node][voxel_id]`; if unoccupied, mark occupied and spool to node's scratch file; else descend to `node.child(octant)`.
    - Else (`d == P`): append record to depth-`P` bucket scratch file `bucket[key]`.
  - Flush all `BufWriter`s and rewind all scratch file handles to offset `0`.
- **Pass 3 (`Stage::Encode`) — Sequential Bucket Subtree Build, +1-Level Skew Spill & Direct Streaming LAZ v3 Write**:
  - Open output `PartialFile` (`BufWriter<File>`), write placeholder 375 B LAS 1.4 header + 160 B COPC Info VLR + LASzip VLR + optional WKT/ExtraBytes VLRs + 8 B placeholder `chunk_table_offset`.
  - Stream top-level nodes (`d < P`) in deterministic `NodeKey` order: read scratch file -> bounded-concurrency LAZ v3 `compress_chunk` -> write directly to output file -> record `(NodeKey, abs_offset: u64, byte_size: i32, point_count: i32)` (using `i32::try_from`, M5) + `ChunkTableEntry` -> drop & close scratch handle (OS reclaims disk immediately!).
  - For each depth-`P` bucket in deterministic `NodeKey` order (one bucket at a time):
    - **Skew / Depth-31 Handling (C4)**:
      - If `bucket_bytes <= bucket_ram_cap` AND `bucket_points <= u32::MAX as u64`: load into RAM, run exact `Builder::build(bucket_key, ...)` (using local `u32` indices), encode chunks via bounded-concurrency Rayon + reorder buffer directly to output `PartialFile`, drop handle.
      - Else if `bucket_key.d >= MAX_DEPTH`:
        - If `bucket_bytes > MAX_NODE_BYTES` or `bucket_points > i32::MAX as u64`: return `OptimizerError::TooLarge` (exact parity with in-memory `finish()`).
        - Otherwise load and write as single depth-31 overfull leaf.
      - Else (**+1-Level Recursive Spill**, I1 + C4):
        - Node is guaranteed internal (`bucket_points > leaf_capacity`).
        - Track child counts & quantized bbox during the `+1`-level spill (opening at most 1 node handle + 8 child bucket handles):
          - **No-Progress Fail-Fast (C4)**: if a single child receives `>= parent_points - 2_097_152` AND its quantized bounding box spans `<= 1` quantum on all 3 axes (coincident duplicate points that can never separate), fail fast with `OptimizerError::TooLarge` instead of rewriting 30 times!
        - Drop & close parent bucket handle immediately before recursing into non-empty child buckets (in `octant = 0..8` order)!
  - **Guarantee (I1)**: Out-of-core produces a **node-identical** ADD octree to the in-memory path (exact same set of `NodeKey`s and exact same per-node record sequences; only physical chunk order on disk differs).

### 2.5 Spec-Compliant Multi-Page EPT Hierarchy EVLR (C5)
- **Pass 4 (`Stage::Write` -> `Stage::Finalize` -> `Stage::Done`)**:
  - Record `chunk_table_offset: u64` (as `i64` at `point_offset`), write variable-size LASzip `ChunkTable` directly to output file.
  - Record `evlr_start: u64` and write the `copc`/1000 EVLR containing 1 or more EPT hierarchy pages:
    1. **Strict COPC 1.0 Invariants**:
       - **All offsets are ABSOLUTE file offsets (`u64`)** — both data chunks AND child hierarchy pages (`pointCount == -1`). Never payload-relative!
       - **No duplicate keys**: If key `K` is broken out into a child hierarchy page `page(K)`:
         - In its parent page, `K` appears **ONLY** as the stub `{ key: K, offset: abs_file_offset(page(K)), byte_size: page_bytes(K), point_count: -1 }`.
         - `K`'s actual data entry (`point_count >= 0`; `offset = 0, byte_size = 0` if `point_count == 0`) appears **ONLY** inside `page(K)` (as its first entry, PDAL/copc-lib convention).
       - **Subtree closure**: `page(K)` contains ONLY `K` and descendants of `K` down to the next child-page roots; every stub in `page(K)` has `depth > K.d`. This makes cycles structurally impossible.
       - **Root page first**: `root_hier_offset = evlr_start + 60`, `root_hier_size = root_page.len() as u64` (root page bytes ONLY), while EVLR `record_length_after_header = total_bytes_of_all_pages` (distinct from `root_hier_size`!).
    2. **Deterministic Partition Algorithm (PDAL-style)**:
       - Default `HIERARCHY_PAGE_LIMIT = 16_384` entries (`512 KiB`; overridable via test hook `hierarchy_page_limit`).
       - If total entries `<= HIERARCHY_PAGE_LIMIT`: emit single root page (100% identical to Phase 2B!).
       - Otherwise recursively build pages bottom-up or top-down at level stride `L = 4` (splitting any remaining page `> HIERARCHY_PAGE_LIMIT` at finer depths and folding tiny sub-pages `< 64` entries back into their parent while staying `<= HIERARCHY_PAGE_LIMIT`), emitting the root page at `evlr_start + 60` followed by child pages in deterministic `NodeKey` order, all inside the single `copc`/1000 EVLR payload.
  - Seek to byte `0`, backpatch the LAS 1.4 header (`count: u64`, `by_return[15]`, `min/max`, `evlr_start: u64`), COPC Info VLR (`center`, `halfsize`, `spacing`, `root_hier_offset: u64`, `root_hier_size: u64`, `gps_min`, `gps_max`), and `chunk_table_offset: i64` at `point_offset`.
  - Flush, `file.sync_data()`, and atomically commit `PartialFile`.
- **Rust Reader / Validator / CLI `inspect` Upgrade (C5)**:
  - Update `copc::read_copc`, `decode_copc`, and `optimizer-cli inspect` to follow `pointCount == -1` hierarchy pages via ranged/file reads (never loading entire > 4 GiB files into RAM, lifting the `u32::MAX` point count check in `read_copc`).
- **Desktop `server.rs` Multi-Range Nit (M7)**:
  - `server.rs` is already `u64`-safe for `> 4 GiB` files; update multi-range requests (currently falling back to full 200 body) to serve `416` or first range so a multi-range request never accidentally streams a 10 GB file!

---

## 3. Frontend Contract: Lazy On-Demand COPC Hierarchy Streaming (`packages/core`) (C1, C2, I6)

1. **Shallow-Copy-Safe Node State (C1)**:
   - Do **NOT** introduce a nested mutable `hierarchyPage.state` object!
   - Reuse the existing primitive `LodNode.externalState?: 'unexpanded' | 'loading' | 'expanded' | 'failed'` (safely duplicated by `StreamingScene.copyRoot()` shallow copies during `replaceLayerSource` staging and rollback!).
   - Attach an **immutable** descriptor `copcPage?: { readonly offset: number; readonly size: number; readonly source: CopcSource; readonly header: CopcHeader }` on stub `PointNode`s (`content === null`, `externalState === 'unexpanded'`).
   - Remove the shared `seenPages: Set<number>` across tree copies; enforce structural subtree closure on every parsed child page (`entry` must be `K` or a strict descendant of `K`, and every `-1` stub inside `page(K)` must have `entry.depth > K.d` and `offset >= header.pointOffset`), making cycles impossible by construction!
2. **Fetch Trigger & Prefetch (C2)**:
   - In `GlobalBudgetManager.traverse()` point-cloud traversal:
     - When traversal **reaches** a visible `PointNode` with `node.externalState === 'unexpanded'` (meaning its parent met the refinement test — identical to `visitMesh`!), enqueue it in `desired` with `pointCount = 0`, priority = node SSE, and do NOT descend.
     - Also prefetch stub children one level ahead when a resident/visited node is close to refinement so the 2-RTT page+chunk boundary hides seamlessly behind camera motion.
     - Exempt zero-GPU-byte external page expansions (`pointCount === 0`) from the `draining` VRAM gate so hierarchy expansion is never stalled by VRAM trimming!
3. **Decode Worker & `StreamingScene` Integration (C1, I6)**:
   - Add a dedicated decode-worker request type (`'copc-hierarchy-page'`) in `packages/core/src/workers/decode.ts` that fetches the HTTP/Blob Range `(offset, size)` and returns parsed `CopcEntry[]` (validated for subtree closure relative to `K`).
   - Add a COPC branch to `StreamingScene.expand()` and `backend.error()` (clean error formatting without requiring `node.externalUri!`).
   - In `StreamingScene.expand()` on the main thread:
     - Check `signal.throwIfAborted()` **before** mutating `node.children` synchronously (prevents duplicate children on abort races).
     - Attach the **exact same main-thread `CopcHeader` reference** (preserving `header.colorShift` from `resolveCopcColorShift()`, which continues sampling root-page nodes only).
     - Register **every newly created child `PointNode`** in `owners.set(child, owner)` so layer transforms, `layerSlot`, visibility, opacity, and culling work identically to root-page nodes!
     - Enforce a bounded expanded COPC node cap (`MAX_COPC_NODES`, e.g. `250_000` nodes, collapsing distant idle non-resident subtrees back to `'unexpanded'` if exceeded) so JS heap stays bounded even when flying across 10B+ point datasets.
     - Reuse `GlobalBudgetManager`'s existing concurrency, abort-on-release/cutover, and retry-with-backoff lifecycle.

---

## 4. Verification Plan (I8)

1. **Rust Optimizer Tests (`tools/optimizer`)**:
   - **Node-equivalence test**: compare fast in-memory path vs forced out-of-core path (via decoupled test hook) on Phase 2B fixtures — assert exact same `NodeKey` set and exact same per-node decoded record sequences + multiset hash!
   - **Multi-page hierarchy test**: override `hierarchy_page_limit = 8` on multi-level input; verify absolute offsets, root page first, `root_hier_size != evlr_len`, no duplicate data keys, subtree closure, and clean decode in BOTH Rust `read_copc`/`decode_copc` AND `packages/core` `loadCopc()`.
   - **Skew & Depth-31 tests**: coincident duplicate points fail fast with `TooLarge`; clustered corner points trigger `+1`-level recursive spill and succeed with exact multiset hash.
   - **Cancellation & Crash-Safety**: cancel mid-Pass-1 / Pass-2 / Pass-3 leaves zero partial output and zero leftover scratch dirs.
   - **Zero Regression**: 75 Phase 2B golden fixtures report `drift: 0`; `cargo clippy --all-targets -- -D warnings` clean; SPDX policy 0 native deps.
2. **Core Vitest Tests (`packages/core`)**:
   - Multi-page COPC lazy hierarchy test: `loadCopc()` performs **exactly 1 hierarchy-page read** (root page only); traversing one octant expands ONLY that octant's child page on demand, preserves `CopcHeader.colorShift` and `owners` (layer transform), and survives `copyRoot()` + rollback without losing `'unexpanded'` state!
3. **Real-World 100M+ Scale Verification**:
   - Build **`samples/tokyo-real/gsi-100m-tokyo.copc.laz`** (**100M+ real GSI 1m-mesh Tokyo points**) through the out-of-core builder (also testing multi-page mode via `--hierarchy-page-limit` or verifying per-chunk decode!), verify peak RAM stays bounded, and stream live overlaid with **PLATEAU 2025 Tokyo LOD2** in Chrome WebGPU!
