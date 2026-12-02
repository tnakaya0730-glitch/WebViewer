# ADR 0006: Direct Large 3DGS `.ply` Loading in the Web Viewer (Streaming Preview + Multi-Threaded WASM Out-of-Core Streamed SOG in Ephemeral OPFS)

- **Status**: Accepted (Rev.3 — incorporates Claude Opus 5.5 `xhigh` Design Review + Code Review findings, including explicit JSPI browser matrix and command/boot API additions)
- **Date**: 2026-12-02
- **Builds on**: ADR 0002 (3DGS Pipeline), ADR 0005 (Out-of-Core 3DGS Streamed SOG + Moment-Matching Merge)

---

## 1. Context & Locked Product Decisions

Today, loading a `.ply` directly in the browser (`apps/web` + `packages/core`) is hard-capped at `MAX_FILE_BYTES = 500 MiB` and `MAX_SPLAT_POINTS = 3_000_000` (`packages/core/src/splat/loaders.ts:8-9`), URL `.ply` sources buffer the entire response into a `Blob` (`workers/decode.ts:141`), and user-loaded static `.ply` layers ignore `vramBudgetMb`. Real drone captures such as `bigsur_v2.ply` (`10,000,000` SH1 splats, `991.8 MiB`) therefore fail immediately in the Web version even though our pure-Rust optimizer builds them in `42.1 s` (1 thread) / `19.5 s` (2 threads) / `13.4 s` (4 threads) at `290–330 MiB` RAM (~91% parallelizable).

Locked specification decisions:
1. **Instant Preview + Automatic Full-LOD Upgrade (`> plannedStaticCapacity`)**: Render a deterministic uniform-stride preview while building full Streamed SOG LOD in the background, then swap via `replaceLayerSource` with a quality gate (no drop to 65k coarse root).
2. **Single LOD Engine (`B1`)**: Compile pure-Rust `optimizer-cli` (`webviewer-opt`, `#![forbid(unsafe_code)]`, zero C/C++ deps, zero new crates) to `wasm32-wasip1` to generate standard Streamed SOG (`lod-meta.json` + `.webp`).
3. **Multi-Threaded WASM Execution**: Parallel 2–4 worker WASM chunk-encoder pool when `capabilities.crossOriginIsolated` (COOP/COEP, configured for dev/preview in `apps/web/vite.config.ts` and required in production hosting), cleanly degrading to inline single-thread encoding using the exact same `.wasm` binary when `!crossOriginIsolated`.
4. **Ephemeral OPFS Only**: Store temporary scratch and Streamed SOG output strictly under `webviewer-ply-tmp/<sessionId>/<jobId>/` (random URL-safe IDs), protected by a tab-lifetime Web Lock, deleted on layer removal/cancellation and swept automatically on startup.
5. **Static `.ply` VRAM Budget Enforcement + Header-Time SH Fallback**: Enforce `vramBudgetMb` across the whole static splat set via a dedicated planning function (never touching `fixedSplatCount`, `splatArenaBudget()`, or Phase 2A's `278,947,600 B` non-streaming invariant!).
6. **URL Large `.ply` Streaming (`ReadableStream`)**: Stream HTTP URL `.ply` via `response.body.getReader()` (removing the 500 MiB wall for `.ply`, mirroring into OPFS during the single Phase 1 stream when Phase 2 is triggered).

---

## 2. Phase 1 Design: Streaming Direct `.ply` Loader, Static VRAM Gate & Parallel Preview

### 2.1 Whole-Static-Set VRAM Gate & Planning Protocol (`I1`, `I2`, `M3`–`M5`)
- Split `MAX_SPLAT_POINTS` into per-format caps (`MAX_SPZ_SPLAT_POINTS = 3_000_000`, `MAX_SOG_SPLAT_POINTS = 3_000_000`), replacing the hard PLY cap with a dedicated planner (`planStaticSplatFileLoad`) that **NEVER** modifies `fixedSplatCount`, `splatArenaBudget()`, `fixedCount`, or `residentCountLimit` (preserving Phase 2A's byte-exact `278,947,600 B` baseline!).
- Add `staticSplatAllocationBytes(pages, hasSh)` alongside `streamingSplatAllocationBytes` (asserted equal to `GpuResourceTracker` bytes in tests):
  - `PAGE_ELEMENTS = 65_536`; per-slot GPU cost is `80 B` (SH0: A16 + B16 + radix20 + projected24 + cpuRefs4) or `128 B` (SH: `+48 B` Stream C, a **37.5% VRAM** and **60% CPU RAM** saving when SH0 is chosen).
  - Account for the **whole static splat set** sharing one arena (`<= MAX_STATIC_SCAN_ELEMENTS = 4_194_304`), including existing static layers and pending concurrent load reservations (`I2`), and mirror `actualShDegree` (`arenaAllocator.ts`: SH3 up to 42 pages / `2.75M` under default 128 MiB binding limits, or 2× via `splitPage` under adapter limits).
  - Available bytes: `vramBudgetBytes - (tracker.bytes - splatPipelineBytes)`.
  - **Keep SH (`Stream C`) whenever it fits the budget**, regardless of the current `splatShDegree` toggle, so users can toggle SH0↔SH3 after loading without losing SH data; fall back to SH0 at header time only when SH exceeds the static VRAM budget or `actualShDegree` cap. Plan is fixed at load time (later setting changes do not retroactively re-parse or truncate).
- **Two-Step Planning Protocol (`I2`)**:
  1. Lightweight header probe (local `File.slice(0, 1 MiB)` or streaming URL header scan) extracts `headerCount`, `stride`, `hasSh`, `dataOffset`.
  2. Render worker computes `StaticSplatPlan` (checking `tracker`, device limits, existing static layers, active streaming mode `C1`, and concurrent reservations) and reserves the planned bytes until load completes or aborts.
- **No `MAX_FILE_BYTES` Wall for `.ply`**:
  - Local `File`: stream `16 MiB` row-aligned windows (65,536-row page multiples ≈ 6.8–16.3 MiB) via `File.slice()`.
  - HTTP URL `.ply` (`I11`): byte-level incremental parser over `response.body.getReader()` handling: `end_header` split across chunks, non-vertex elements preceding `vertex`, partial-row carryover across chunks, EOF truncation detection, `Content-Encoding` safety (never trusting `Content-Length` as decoded byte length), and `null` body guard.

### 2.2 Parallel Local-File Parsing & Deterministic Row-Stride Preview (`I10`, `M5`)
- **Lane Routing (`I10`)**: Add a dedicated PLY page-parse worker request routed to the `geometry` (×2) and `bulk` (×1) decode lanes, **keeping the `splat-stream` lane completely free** for live Streamed SOG chunks. Each completed page writes directly into the preallocated final `Stream A/B/C` arrays (transient RAM = only in-flight pages).
- **Deterministic Row-Stride Subsample (`M5`)**:
  - When `headerCount > targetCount` (for Phase 1 static cap OR Phase 2 hybrid preview), select exact row indices `r_i = Math.floor((i * headerCount) / targetCount)` (safe integer while `H * T < 2^53`), choosing a `PAGE_ELEMENTS`-multiple `targetCount` (e.g., `1_048_576` = 16 pages = `80.0 MiB` SH0 VRAM, same page cost as `1_000_000`!).
  - **Preview sizing depends on Phase 2 feasibility (`C1`, `I3`)**:
    - Run the Phase 2 OPFS/quota + combined-static-layer preflight **before** picking preview count: if Phase 2 will NOT run (private window, insufficient quota, or incompatible coexisting static layer), load up to the full Phase 1 static capacity (`<= 4_194_304`).
    - If Phase 2 WILL run, size preview so `previewStaticVram + streamingSplatAllocationBytes(plan)` fits within `vramBudgetMb` (and within `(P - ceil(P/4)) * 65_536` if a Streamed SOG layer is already active!).
  - Surface `preview?: boolean`, `sourceSplatCount?: number`, `sourceShDegree?: SplatShDegree`, `shDowngraded?: boolean`, `plyUpgradeReady?: boolean` on `AssetLoadEvent`, optional `plyJobId` / `maxPreviewSplats` on `AddLayerSource`, `opfsSessionId` on worker `boot`, and a `cancelLayerReplacement` `ViewerCommand` for clean cancellation during staged swaps.
  - For URL `.ply` sources (`C5`, `I11`): uniform row-stride requires the full download, so URL preview either streams progressively during the single download (mirroring to OPFS simultaneously when Phase 2 is enabled — NEVER using `ReadableStream.tee()`!) or uses Range-sampled blocks when `Accept-Ranges: bytes` is advertised without `Content-Encoding`.

---

## 3. Phase 2 Design: Stable WASI Command `webviewer-opt` + Parallel OPFS Encoder Pool + Atomic Swap

### 3.1 WASI Command Architecture (`C2`, `C3`, `C4`, `I5`, `I6`, `M1`, `M2`, `M6`, `M7`, `M10`)
- **Zero `unsafe`, Zero New Crates, 100% Stable Rust (`rustc 1.96`, `wasm32-wasip1`)**:
  - Make `laz` optional in `optimizer-core/Cargo.toml` behind a default feature (`full` / `copc` + `tiles`), enabling a lean `--no-default-features --features sog` WASM build of `optimizer-cli` (`webviewer-opt.wasm`) vendored under `packages/core/vendor/optimizer-wasm/` (matching `vendor/basis/` and `vendor/draco/`) with `scripts/build-optimizer-wasm.mjs`.
  - **WASI Entry Point (`C2`)**: Add `--no-atomic-publish` (and `#[cfg(target_os = "wasi")]` guards bypassing `std::process::id()`, `std::path::absolute()` / `canonicalize()`, and directory renames in `atomic.rs`), writing directly into the ephemeral job dir and publishing atomically by writing `lod-meta.json` last!
  - **Mid-Build Scratch Unlink (`C3`)**: Enable `remove_file` after open for `#[cfg(any(unix, target_os = "wasi"))]` in `ScratchDir::file()`, and implement unlink-while-open in the JS WASI shim (deferring OPFS `removeEntry` until `fd_close`), reclaiming spill buckets immediately as each Morton subtree finishes!
  - **Browser Memory Profile (`I5`, `M7`)**: Add an explicit `SogOptions` browser profile (e.g. `--browser-budget` or explicit `min_budget_mb_override` field — keeping native `MIN_MEMORY_BUDGET_MB = 768` and SH3 `1024 MiB` boundary tests untouched!):
    - Allows `512 MiB` (SH0–2) and `768 MiB` (SH3, auto-clamping `max_file_splats <= 65_536`).
    - When `max_file_splats <= 65_536`, scale default `sh_palette` down to `max_file_splats / 4` (`16_384` instead of `65_535`, avoiding 1:1 palette waste per `M7`).
    - Pass external encoder pool size explicitly so `encode_slots` is not stuck at `rayon::current_num_threads() == 1`; move encoder scratch out of the builder's budget (aggregate tab budget = builder ~250–350 MiB + `N` × ~40–60 MiB per encoder worker, terminated immediately on completion so WASM linear memory is 100% reclaimed!).
- **Phase 2a (Single-Thread Inline Baseline — runs in JSPI-capable engines including `!crossOriginIsolated`)**:
  - **WebAssembly JSPI Requirement (`I1`)**: Because OPFS handle acquisition (`getDirectoryHandle` / `getFileHandle` / `createSyncAccessHandle`) is asynchronous in browsers while WASI preview1 syscalls (`path_open`, `path_create_directory`, `path_unlink_file`) are synchronous, `wasiShim.ts` uses **WebAssembly JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`)** — natively supported in Chromium/Edge (WebGPU's primary desktop target) and modern JSPI-enabled browsers. On engines without JSPI (e.g., Safari or non-JSPI Firefox), Phase 2 degrades gracefully to the **Phase 1 full-capacity static load** (`<= 4,194,304` splats) with a clear non-fatal UI notice!
  - Dedicated **Builder Worker** runs `webviewer-opt.wasm` (`sog /in.ply -o /job/out --mode streamed --no-atomic-publish --progress json ...`).
  - Input `/in.ply`: synchronous `FileReaderSync` over `File.slice()` with an **8–16 MiB read-ahead buffer** in the WASI shim (no OPFS copy of the 1 GB local input!; URL sources read from the OPFS mirror written during Phase 1).
  - Progress JSON lines on `fd 2` (`stderr`) forward directly via `postMessage`.
- **Phase 2b (Multi-Worker Parallel Encoder Pool — active when `capabilities.crossOriginIsolated` + JSPI, `C4`)**:
  - Add `webviewer-opt encode-chunk <job.bin> <outdir>` subcommand (zero `unsafe` FFI!).
  - Leverage the existing `Packer.schedule: &mut dyn FnMut(String, Vec<Splats>, usize) -> Result<()>` hook (`sog/stream.rs:111`): when external encoders are enabled, serialize flushed chunk inputs to `/job/scratch/jobs/<seq>.bin` and write a small job descriptor to a WASI shim control fd; emit per-chunk `Encode` progress and call an explicit drain barrier before `encode()` returns.
  - Pool of **`min(4, max(2, floor(hardwareConcurrency / 2)))` Encoder Web Workers** (2–4 workers depending on host core count) reads each `<seq>.bin`, runs `webviewer-opt.wasm encode-chunk`, writes the `.webp` + `meta.json` directly into `/job/out/<chunk>/`, removes `<seq>.bin`, and signals completion via `SharedArrayBuffer` + `Atomics.notify`.
  - **Deadlock-Freedom Guarantees (`C4`)**:
    1. Encoders never wait on the builder.
    2. Builder blocks only in shim `Atomics.wait` calls with a finite timeout and cancel-flag check.
    3. A **responsive coordinator** (main thread / job controller, NOT the blocked builder) watches encoder `error` events / traps and writes failure status into the SAB + notifies the builder.
    4. Cancellation terminates builder + all encoder workers immediately.
  - **Determinism (`I6`)**: Assert WASM-vs-WASM byte identity across runs AND across encoder-pool sizes (`1` vs `3–4`), and WASM-vs-native decoded-attribute equivalence within 1-ulp libm tolerance.

### 3.2 `opfs:` Resolver & Orchestration Boundaries (`I7`, `I8`, `I9`)
- **Single Choke-Point Resolver (`I9`)**: Handle `opfs:///webviewer-ply-tmp/<currentSessionId>/<jobId>/...` directly inside `fetchAsset` (`packages/core/src/scene/assetError.ts:10`), returning `new Response(await fileHandle.getFile())` (snapshot read after writer closes all `SyncAccessHandle`s). Restrict strictly to `webviewer-ply-tmp/<currentSessionId>/` (rejecting traversal or foreign paths). `decodeManifest` and `SogFileCache` work unchanged; `blob:` manifests remain rejected.
- **Ephemeral OPFS & Multi-Tab Safety (`I7`)**:
  - Unified path: `webviewer-ply-tmp/<sessionId>/<jobId>` (random URL-safe IDs, never layer IDs).
  - Acquire tab-lifetime Web Lock `navigator.locks.request('webviewer-ply-session-' + sessionId, ...)` in `apps/web` (or `createViewer.ts`) **before** creating any directory (never in the builder worker!).
  - Startup sweep iterates `webviewer-ply-tmp/*` and for each foreign session requests `navigator.locks.request(name, { ifAvailable: true }, async (lock) => { if (lock) await removeEntry(session, { recursive: true }); })` — deleting strictly inside the lock callback!
  - On layer removal / cancel / error: `terminate()` builder + encoder workers, then `removeEntry(jobId, { recursive: true })` with exponential backoff retry (for async `SyncAccessHandle` release). Best-effort `pagehide` cleanup skipped when `event.persisted`.
  - **Quota Preflight (`C3`, `M8`)**: Re-check `navigator.storage.estimate()` per job: require `>= 1.4 * inputBytes` for local `File` (`>= 2.4 * inputBytes` when mirroring a URL). Handle mid-build `QuotaExceededError`/`ENOSPC` gracefully by keeping the Phase 1 preview and showing a clear notice.
- **Orchestration Split (`I8`)**:
  - `packages/core` exports the DOM-free WASM builder job API (worker orchestration, WASI shim, OPFS helpers) and `opfs:` `fetchAsset` resolver.
  - `apps/web` owns the `WebPlyJobStore` (following the exact `DesktopJobStore` precedent in `apps/web/src/App.tsx:150-195`), progress/cancel UI, tab session lock & startup sweep, and OPFS cleanup on layer removal. Route both `addLayer` and the legacy PLY file picker (`ControlPanel.tsx:113`) cleanly.

### 3.3 Combined-Layer Preflight & Quality-Gated Atomic Swap (`C1`, `I3`, `I4`)
- **Preflight (`C1`)**: Before launching Phase 2, check coexisting static splat layers against `(P - ceil(P/4)) * 65_536` (`P = streamingSplatPageCapacity(fixedSplatCount(vramBudgetMb))`). If coexisting static layers would be truncated by entering streaming mode, skip Phase 2 cleanly, keep the Phase 1 preview, and tell the user to raise `vramBudgetMb` or remove other static splat layers.
- **Coexistence Accounting (`I3`)**: Subtract live preview bytes in `replacementPlan` so staging preview + new streamed pipeline respects `vramBudgetMb` even when geometry streaming is active.
- **Quality-Gated Swap (`I4`)**: Extend `replaceLayerSource` readiness for preview→streamed swaps so commit waits until streamed `residentCount >= Math.min(previewCount, plannedResidentCount)` OR `!remainingDetail` (bounded by the existing 30 s staging timeout, committing at the deadline if `hasLayerContent` is already true instead of discarding a finished build), preventing a jarring drop from a 1 M preview down to a 65 k coarse root!

---

## 4. Verification Plan
1. **Phase 1**:
   - `staticSplatAllocationBytes` equality test against `GpuResourceTracker`, Phase 2A `278,947,600 B` unchanged, SH3→SH0 header fallback & concurrent-reservation tests.
   - URL `ReadableStream` `.ply` tests (split `end_header`, pre-vertex elements, mid-row chunk split, truncated EOF, `Content-Encoding`).
   - Parallel local-File parsing & deterministic row-stride preview tests.
2. **Phase 2a & 2b**:
   - Native Rust tests (`--no-atomic-publish`, `encode-chunk`, browser budget profile, `laz`-optional `sog`-only build, `cargo test` + `clippy -D warnings` + `#![forbid(unsafe_code)]`).
   - WASM-vs-WASM byte identity across runs & encoder pool sizes (`1` vs `4`) + WASM-vs-native decoded-attribute tolerance test.
   - `opfs:` `fetchAsset` restriction tests, Web-Lock multi-tab sweep tests, C1 combined-layer preflight, I4 quality-gated swap, and Chrome WebGPU E2E on `bigsur_v2.ply` (10 M splats, 991.8 MiB): preview in `< 3 s`, full 4-encoder Streamed SOG build in `~20–35 s`, zero uncaptured GPU errors, clean OPFS removal on layer delete!
