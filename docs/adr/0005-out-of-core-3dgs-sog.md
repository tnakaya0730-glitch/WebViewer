# ADR 0005: Out-of-Core Large-Scale 3DGS (`sog`) Builder & Moment-Matching Gaussian Merge (Rev.2)

- **Status**: Accepted Contract (Rev.2 — incorporates all 14 Claude Opus 5.5 `xhigh` Design Review C1–C3, I1–I9, M1–M10 fixes)
- **Date**: 2026-12-02
- **Scope**: `tools/optimizer` (`optimizer-core/src/sog.rs` + `sog/*`, `optimizer-core/src/atomic.rs`, `optimizer-cli/src/main.rs`), `apps/desktop` (`desktop-runtime/src/jobs.rs`), `packages/core/test/fixtures/generate-phase2b-fixtures.mjs`

---

## 1. Context & Problem

In Phase 2B, `tools/optimizer/crates/optimizer-core/src/sog.rs` implemented an in-memory PLY -> SOG v2 / Streamed SOG (`lod-meta.json` v1) converter with two limitations:
1. **In-Memory Scale Ceiling**: `convert()` reads the entire `.ply` into a single `Vec<u8>`, holds all splats in RAM, retains all leaf indices during `coarsen()`, and buffers all encoded WebP files in RAM before writing. CLI `auto` and `inspect` also read whole PLYs into RAM.
2. **Coarse LOD Visual Quality**: `LodBuilder::coarsen()` uses single-splat subsampling with heuristic `cbrt(leaves / target)` scale boosting, which lacks smooth color/SH anti-aliasing and directional covariance merging at distant LODs.

This ADR specifies a **strictly memory-bounded (`SogMemoryPlan`) Out-of-Core Streamed SOG builder** paired with **associative, optical-depth-conserving Moment-Matching Gaussian Merge coarsening**, pure Rust (`#![forbid(unsafe_code)]`), zero new crates.

---

## 2. Mathematical Specification: Associative Moment-Matching Gaussian Merge (C3, I4, I9, M1–M3)

### 2.1 Coarsen Mode & API (`I6`)
- Add `SogCoarsenMode`:
  - `Merge` (**new default** for Streamed SOG): bottom-up Moment-Matching Gaussian Merge on children's LOD splats.
  - `Subsample` (legacy fast mode, selectable via `--coarsen subsample`; existing Subsample-specific unit tests pin `Subsample` explicitly).
- Keep `LodNode` representation cleanly typed (e.g., internal merged splat representation or `LodContent` enum supporting both `Indexed(Vec<(u32, f32)>)` for `Subsample` and `Owned(MergedSplats)` for `Merge` without breaking `Subsample` unit tests!).

### 2.2 Exact-`T` Rank-Proportional Spatial Clustering with Extent Guard (`I4`)
Given `N` child-level splats in a parent node:
- Target count: `T = (N / 4).clamp(1, leaf_capacity)`.
  - Note: when `N > 4 * leaf_capacity` (e.g. an 8-child node with `N = 8 * leaf_capacity`), capping `T = leaf_capacity` merges up to `8:1` cleanly.
- **Rank-Proportional Splitting (produces EXACTLY `T` clusters)**:
  - Recursively split slice `indices[start..end]` with requested cluster count `t`:
    - If `t <= 1` or `len <= 1`: emit 1 cluster.
    - Otherwise split `t_left = t / 2`, `t_right = t - t_left`, and `split_at = (len * t_left / t).clamp(1, len - 1)`.
    - Pick the longest position-extent axis of the slice (tie-break: lowest axis `0 < 1 < 2`), partition at `split_at` via `select_nth_unstable_by` with **ordinal index tie-break** (so coincident splats always split evenly!).
  - Guarantees **exactly `T` clusters**, each of size `floor(N/T)` or `ceil(N/T)`, on BOTH thin 2D building facades AND 3D foliage!
- **Spatial Extent Guard (`I4`)**:
  - Let `node_extent = max_axis(node_position_max - node_position_min)` and `max_cluster_span = (node_extent / (T as f64).cbrt().max(1.0)) * 4.0` (clamped from below by `1e-4`).
  - If a cluster's position span exceeds `max_cluster_span` (e.g., isolated outlier splats far from the cluster core), retain only the spatial median core within `max_cluster_span / 2` per axis (falling back to the highest-weight member if the core is empty), intentionally dropping spatially isolated outlier mass `(W, O)` from that coarse cluster while full-detail child nodes still preserve those isolated splats — so distant floaters never fuse into giant hazy blobs or over-darken local terrain clusters!

### 2.3 Exact Associative Moment-Matching Merge Math (`C3`, `M1`–`M3`)
Every splat flowing bottom-up carries explicit **additive mass scalars** `(weight: f64, optical_mass: f64, tau_sum: f64)` (`+24 B` in merge working structs and spilled summaries; never written to SOG textures):
- **Quaternion & Covariance Convention (`M1`)**:
  - PLY & SOG `rotation` is **`(w, x, y, z)`** (`rot[0] = w`).
  - Rotation matrix $R$ is built column-wise (Hamilton convention matching `project.wgsl:27-37`), so $\Sigma = R \cdot \text{diag}(s_0^2, s_1^2, s_2^2) \cdot R^T$ where column $k$ of $R$ is eigenvector $v_k$ paired with scale $s_k = \exp(\text{log\_scale}[k])$.
- **Leaf Initialization** (for raw splat $i$):
  - $\alpha_i = \text{clamp}(\sigma(\text{opacity}_i), 0.0, 1.0 - 10^{-6})$
  - $s_{i,k} = \exp(\text{clamp}(\text{log\_scale}_{i,k}, -20.0, 20.0))$
  - **2D Footprint Area (`C3`)**: sort the 3 scales $s_{\max,0} \ge s_{\max,1} \ge s_{\max,2}$ and define **$A_i = s_{\max,0} \cdot s_{\max,1}$** (exact face-on footprint area for planar sheets, needles, AND isotropic spheres — eliminates the 465× under-weighting of flat splats and the $2.52\times$ per-level planar drift of $(\det \Sigma)^{1/3}$!).
  - Optical depth: $\tau_i = -\ln(1 - \alpha_i)$.
  - Initial additive weight: $W_i = \alpha_i \cdot A_i$.
  - Initial additive optical mass: $O_i = \tau_i \cdot A_i$.
- **Single-Splat Cluster ($m = 1$) (`C3`, `M1`)**:
  - **Bit-exact passthrough** (no eigendecomposition, no clamp, no rounding; preserves original `position`, `scale`, `rotation`, `dc`, `opacity`, `rest`, `W`, `O` identically!).
- **Multi-Splat Cluster ($m \ge 2$)**:
  - **Relative Outlier Weight Cap (`M3`)**: compute median positive weight $w_{\text{med}}$ of the cluster; cap individual contribution weights at $w_i^{\text{eff}} = \min(W_i, 16.0 \cdot w_{\text{med}})$ when computing moments (fallback to uniform `1.0` if all $W_i \le 0$). Note: for pure associativity on normal non-outlier splats ($W_i \le 16 w_{\text{med}}$), $w_i^{\text{eff}} = W_i$ identically!
  - **Additive Totals**: $W_{\text{sum}} = \sum W_i$, $O_{\text{sum}} = \sum O_i$, $\tau_{\text{sum}} = \sum \tau_i$.
  - **Merged Mean**: $\bar{\mu} = \frac{\sum w_i^{\text{eff}} \mu_i}{\sum w_i^{\text{eff}}}$.
  - **Merged 3D Covariance**: $\bar{\Sigma} = \frac{\sum w_i^{\text{eff}} (\Sigma_i + (\mu_i - \bar{\mu})(\mu_i - \bar{\mu})^T)}{\sum w_i^{\text{eff}}}$.
  - **Exact 3×3 Symmetric Jacobi Eigendecomposition (`M1`, `M2`)**:
    - Relative convergence threshold: `off_diag.abs() <= 1e-12 * trace.max(1e-30)` (max 32 sweeps) so tiny splats ($\lambda \approx 10^{-16}$) keep exact orientation!
    - Sort eigenvalues $\lambda_0 \ge \lambda_1 \ge \lambda_2$; eigenvectors stored as **columns** of $V = [v_0, v_1, v_2]$; enforce right-handedness (`if det(V) < 0 { negate v_2 }`).
    - Convert $V \to$ unit quaternion `(w, x, y, z)` via Shepperd's method into `rotation[0..4]`.
    - `log_scale[k] = (0.5 * lambda_k.max(exp(-40.0)).ln()).clamp(-MAX_LOG_SCALE, MAX_LOG_SCALE)`.
  - **Merged SH (`dc` & `rest` channel-major)**: $\bar{c} = \frac{\sum w_i^{\text{eff}} c_i}{\sum w_i^{\text{eff}}}$.
  - **Merged Opacity (Exact Optical-Depth Conservation, No Haze Floor) (`C3`)**:
    - Merged 2D footprint area: $\bar{A} = \sqrt{\max(\lambda_0, 10^{-36}) \cdot \max(\lambda_1, 10^{-36})}$.
    - Beer-Lambert upper bound (strictly associative across retained leaves): $\alpha_{\text{max}} = 1 - e^{-\tau_{\text{sum}}}$.
    - Merged opacity:
      $$\bar{\tau} = \frac{O_{\text{sum}}}{\max(\bar{A}, 10^{-18})}, \quad \bar{\alpha} = \min\left(1 - e^{-\bar{\tau}},\; \alpha_{\text{max}}\right)$$
    - **No `1/255` floor**: if $\bar{\alpha} \le 10^{-6}$, set `opacity = -14.0` (quantizes cleanly to `0` in `u8` with zero haze); else `opacity = ln(alpha_clamped / (1 - alpha_clamped))` where `alpha_clamped = alpha.min(1.0 - 1e-6)`.
    - Carry forward $(W_{\text{sum}}, O_{\text{sum}}, \tau_{\text{sum}})$ on the merged splat so parent merges stay associative when outlier caps do not fire!
- **Per-Axis Exact Ellipsoid AABB Bounds (`I9`)**:
  - Replace isotropic `3 * exp(max log_scale)` padding with the exact per-axis 3σ ellipsoid half-extent: `half[c] = 3.0 * sqrt(Sigma[c][c])` (clamped via `MAX_LOG_SCALE`), eliminating 3× root-bounds bloat on flat sheets and needles!

---

## 3. Out-of-Core Pipeline, `SogMemoryPlan` & Runtime Contracts (C1, C2, I1–I8, M4–M9)

### 3.1 Explicit `SogMemoryPlan` & Per-SH Floor (`C1`, `I3`, `I5`)
Analogous to `copc.rs::MemoryPlan`, compute `SogMemoryPlan::new(budget_bytes, coefficients, max_file_splats, leaf_capacity, threads)` inside the active Rayon pool (`rayon::current_num_threads()`):
- Let `rec_bytes = (14 + 3 * coefficients) * 4` (`56 B` SH0, `92 B` SH1, `152 B` SH2, `236 B` SH3) and `merge_bytes = rec_bytes + 24` (additive `W, O, tau_sum` as `f64`).
- **Per-chunk encode scratch**: `per_chunk_scratch(coefficients, chunk_splats) = chunk_splats * (rec_bytes + 64) + sh_palette_overhead` (~`28 MiB` SH0, ~`48 MiB` SH1, ~`128 MiB` SH3 at `chunk_splats = 262_144`).
- **Fixed overhead**: `64 MiB` (runtime + metadata + Pass-2 64×128 KiB = 8 MiB writers).
- **Summary stack budget (`I3`)**: By processing depth-`P` buckets in **Morton / depth-first order** and **eagerly merging siblings as soon as a parent's non-empty children finish**, at most `7 * (P + max_spill_depth)` sibling summaries live on the stack (or spilled to `ScratchDir` when total summary RAM exceeds `summary_budget = min(128 MiB, budget / 8)` -> **hard-capped at <= 128 MiB** instead of 990 MB!).
- **Packer buffer budget & Quantization Error Guard (`C1`, `M5`, `I1`)**: Hard-capped at `packer_budget = min(256 MiB, budget / 4)`. Whenever adding a node would exceed `max_file_splats` OR excessive spatial extent (`M5`) OR signed-log UNORM16 world half-step quantization error relative to the chunk's smallest manifest bound extent (checked even on underfilled chunks `< min_node_splats`), flush that level immediately; whenever global buffered bytes exceed `packer_budget`, flush the largest open level immediately to disk! After all chunks flush, run a bottom-up manifest post-pass padding each node's bound by its file's exact per-axis UNORM16 quantization half-error + `f32` storage ulp and re-unioning parent bounds so `parent ⊇ child` holds strictly!
- **Bounded Encode Concurrency (`I5`)**:
  - `encode_budget = min(budget / 3, threads * per_chunk_scratch)` -> `encode_slots = (encode_budget / per_chunk_scratch).clamp(1, threads)`.
  - Run parallel chunk encoding strictly inside **`rayon::scope`** with a bounded `encode_slots` semaphore, joining ALL scoped tasks before returning `Err` on cancellation!
  - Fix `PartialDir::write` (`atomic.rs`) / writers to check `cancel` before creating parent directories and never write after scope unwind!
- **Per-SH Minimum Budget Floor & `leaf_capacity <= max_file_splats` (`C1`)**:
  - `min_budget = fixed + summary_budget_min + packer_budget_min + per_chunk_scratch(1 slot) + min_bucket_working_set`:
  - Enforce **`768 MiB`** floor for SH0/SH1/SH2, **`1024 MiB`** floor for SH3 (auto-reducing `max_file_splats` down to `65_536` when budget is tight at 768–1024 MiB for SH3 so `per_chunk_scratch` shrinks 4×!).
  - Validate `min_node_splats <= max_file_splats` up front in `SogMemoryPlan::new` (failing fast before Pass 1) and clamp `leaf_capacity = (4 * min_node_splats).min(max_file_splats)` so neither leaves nor coarse nodes can ever fail late in `Packer::add`.
- **Bucket working set (`bucket_ram_cap`, record count)**: remainder after `fixed + summary_budget + packer_budget + encode_slots * per_chunk_scratch`, divided by working-set bytes per record (`rec_bytes * 2.5`, accounting for bucket records + subtree merged splats + dropped-before-recurse index vecs `M7`).
- **Fast In-Memory Path**: chosen when `count <= u32::MAX` AND `!force_out_of_core` AND conservative in-memory peak (`count * (merge_bytes * 2.5) + encode_slots * per_chunk_scratch + packer_budget + fixed`) fits inside `memory_budget_bytes`. Both paths stream encoded chunks directly to `PartialDir` (never accumulating all WebP bytes in RAM!).

### 3.2 Honest Node Limit, Runtime Headroom Compatibility & Global Counters (`C2`, `I2`, `M9`)
- **NEVER auto-raise `leaf_capacity` to `262_144` (`C2`)**: keep `leaf_capacity = (4 * min_node_splats).min(max_file_splats)` (default `65_536`, max `MAX_LEAF_CAPACITY = 159_744` sized for the 2.5M / 625-subpage arena to preserve 1.54B-splat scale; emit a report warning when `8 * leaf_capacity / 4096 > 128` for 512 MiB default arenas, which rely on live staging feasibility in `splatStreaming.ts`)!
- **Honest Scale Preflight (`C2`)**: because `lod-meta.json` v1 enforces `MAX_LOD_NODES = 50_000` (`packages/core/src/splat/streamedSog.ts:84`), run the preflight on `ply.layout.count` right after `PlyFile::open` (before Pass 1) AND re-check exact finite `count` after Pass 1: if `estimated_nodes = (count as f64 / (leaf_capacity as f64 * 0.25)) * 1.3 > MAX_LOD_NODES as f64`, return a clear `OptimizerError::TooLarge` advising raising `--min-node-splats` (up to runtime-safe cap) or awaiting a future v2 external-subtree `lod-meta` spec.
- **Global Node & Depth Accounting (`I1`, `I2`)**: pass a shared global `node_count: &mut usize` (checked against `MAX_LOD_NODES`) and exact `global_depth` (initial `P + spill_depth`, clamped so output tree depth `<= 63 < MAX_LOD_DEPTH = 64` matching TS `streamedSog.ts:84`!) into every per-bucket `LodBuilder`.
- **Cache Safety (`M9`)**: clamp/warn if `max_file_splats > 786_432` (since decoded file would exceed `sogFileCache.ts` 64 MiB cache).

### 3.3 Outlier-Safe Bucketing & Coincident-Safe Skew Spills (`I1`, `M6`, `M7`)
- **Pass 1 (`Stage::Read`)**:
  - Stream binary little-endian PLY via `BufReader<File>` (checking `CancelToken` every 65,536 records):
    - **CRLF & Bounded Header (`I7`)**: anchor `end_header` at line start matching `\r?\n`, cap header scan at `1 MiB`, use checked `u64` math for element offsets/sizes, and validate `count * stride <= file_len - header_end` BEFORE allocating!
    - Fix CLI `webviewer-opt auto` and `webviewer-opt inspect` on `.ply` to use `inspect_header` (header-only, ZERO full-file read, `I7`)!
  - Compute `count: u64`, `dropped: u64`, position `min/max`, and sample ~65k reservoir positions for **robust quantile (1%–99%) partition midpoint** so a single far skybox outlier (`1e6`) NEVER collapses the entire scene into 1 bucket (`I1`)!
- **Pass 2 (`Stage::Index`)**:
  - Stream finite splats once into append-mode `ScratchDir` bucket files (`P <= 2`, max 64 buckets, `<= 128` open handles, Windows `FILE_FLAG_DELETE_ON_CLOSE | FILE_ATTRIBUTE_TEMPORARY`, Unix unlink-after-open, `M6`).
- **Pass 3 (`Stage::Simplify` + `Stage::Encode` + `Stage::Write`)**:
  - Process buckets one at a time in deterministic Morton order:
    - **Adaptive Skew Spill (`I1`)**: If a bucket's record count `> bucket_ram_cap` (or `> u32::MAX` splats):
      - Recompute **bucket-local** bounds in a quick scan; if any single octant would receive `> 50%` of the parent (e.g. outliers or coincident points), switch to **2-way rank split with ordinal tie-break** (splitting the file into first half / second half after longest-axis median or pure ordinal half-split when coincident!).
      - This mathematically guarantees `depth <= log2(N / leaf_capacity)` (at most ~16 levels even for 1B coincident splats!), making `MAX_LOD_DEPTH` overflow impossible; if `global_depth >= MAX_LOD_DEPTH - 1` is ever reached while still `> bucket_ram_cap`, return `OptimizerError::TooLarge`.
    - Drop parent bucket handle before descending into child buckets; drop `points: Vec<u32>` before recursing in `LodBuilder::split` (`M7`).
    - Assign deterministic `lod<L>_<k>` filenames sequentially on the packer thread (`I5`) and check `cancel` inside `sh_palette` every 1,024 splits (`M4`).

### 3.4 Report Schema, Desktop Runtime & Golden Fixtures (`I6`, `I8`)
- **Report Schema (`I6`)**: keep `details.mode: "bundle" | "streamed"` untouched; add **`execution: "in-memory" | "out-of-core"`** and **`coarsen: "merge" | "subsample"`** (zero collision!).
- **Desktop Runtime (`I8`)**: `jobs.rs` passes `SogOptions { mode: ..., coarsen: SogCoarsenMode::Merge, memory_budget_bytes: 2048 MiB, temp_dir: Some(key_dir) }`; document that outputs larger than `CACHE_CAP` (4 GiB) remain protected while mounted and are LRU-evicted after unmount.
- **Phase 2B Golden Fixtures (`I6`)**:
  - Pin existing Subsample-specific unit tests (`sog_pipeline.rs:234, 283`, `sog.rs:1179`) to `SogCoarsenMode::Subsample`.
  - Regenerate `packages/core/test/fixtures/phase2b/` cleanly via `node packages/core/test/fixtures/generate-phase2b-fixtures.mjs` under the new `Merge` default, verify `--check` reports `drift: 0`, and re-verify ALL Vitest + Chrome WebGPU `phase2b` & `phase2c` tests!

---

## 4. Verification Plan (`C3`, `M1`, `M8`, `M10`)

1. **Moment-Matching Math Tests**:
   - Single-splat bit-exact passthrough.
   - Non-trivial 3D rotation covariance parity ($\Sigma$ equality, catching transposed $V$ / conjugate quaternion bugs, `M1`).
   - Exact associativity: `merge(merge(a,b), merge(c,d))` matches `merge(a,b,c,d)` on mean, covariance, SH, and optical mass (`C3`).
   - 2D planar lattice transmittance conservation within `±10%` across 6–8 merge levels + Beer-Lambert exactness on coincident splats + zero haze on `1e-4` low-opacity splats (`C3`).
   - Asymmetric per-channel SH1 & SH3 record pack/unpack round-trip (`M8`).
2. **Out-of-Core & Saturation Tests (`M10`)**:
   - Forced out-of-core + tiny `bucket_cap_override` + small `packer_budget` test saturating BOTH eager sibling summaries AND packer flushes on SH0/SH1/SH3 inputs, verifying deterministic byte-identical reruns, `lod-meta.json` decoding in Rust & `@webviewer/core`, skew/coincident rank splits, CRLF PLY headers, hostile truncated PLY count rejection, and cancellation cleanup (including `PartialDir` not re-created!).
3. **Real-World 10,000,000-Splat End-to-End Benchmark & Visual Verification**:
   - Convert `samples/bigsur-10m/bigsur_v2.ply` (`10,000,000` real drone splats, 991.8 MB, SH1) via `webviewer-opt sog --mode streamed --memory-budget-mb 1024`, record wall time & peak working-set RAM, compare `merge` vs `subsample` distant LOD screenshots side-by-side in Chrome WebGPU!
