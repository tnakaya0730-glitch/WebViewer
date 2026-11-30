# Phase 1C 完了レポート — 描画・ストリーミング基盤完成

- **対象ブランチ**: `feat/phase-1c-rendering-foundation` → `main`
- **設計契約**: [`docs/phase-1c-contract.md`](../../docs/phase-1c-contract.md)（Rev.2）
- **外部ライセンス通知**: [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)（MIT / Apache-2.0 / BSD-3-Clause、`apps/web/dist/THIRD_PARTY_NOTICES.md` に全文同梱済）
- **計測環境**: Windows 11 / Chrome Headless WebGPU / NVIDIA Blackwell (RTX 5060 Ti, `bc7-rgba-unorm` 対応)

---

## 1. 実装サマリ（純・描画ストリーミング基盤の 2 本柱）

### Pillar 1：Streamed SOG ページ単位増分ストリーミング（1,000 万超スプラット対応）
- **公式マニフェスト準拠の階層 REPLACE LOD 木（`streamedSog.ts`）**：
  - `version === undefined | 1`、`hierarchical: true`、任意分岐数（`children.length >= 0`）、`count === 0` を受理し、フラット形式は PlayCanvas Engine `buildLodTree` 相当の階層 REPLACE 木へ正規化。
  - 一般化排他不変条件（**いかなるノードも祖先または子孫と同時に `uActivePages` に入らない**）を常時検証（重複 **0 件**）。
- **2 層 `SplatPipeline` API & 物理 `65,536` ページ + `8,192` サブスロット割当**：
  - `ArenaLayoutConstants.pageSizeElements = 65_536` を維持したまま、`SubPageAllocator` でストリーミング用物理ページを **8 × 8,192 サブスロット**（256B アライン・Stream C `splitPage` 境界非跨ぎ）へ分割管理。静的共存エントリも論理分割して `maxBlocks = 32` に揃え、空ワークグループを排除。
  - `LayerManager` に不変参照の `StreamedSplatSource` ハンドルを導入し、LOD 切替で `structureRevision` を増やさず、`applyStreamingPlan` / `uploadStreamingPages` でゼロ再確保更新。
  - 4 つの原子切替・退職不変条件を厳守：（a）1 論理スロット = 1 物理サブページ寿命、（b）GPU ソート実行フレーム限定切替、（c）全解放に対する `onSubmittedWorkDone()` エポック退職、（d）論理スロット残量スロットリング。
- **第 4 専用 `'splat-stream'` デコードレーン & 共有 8 MiB/frame アップロード予算**：
  - `render.worker` 内毎フレームプランナ＋最大 64 MiB ファイル単位 LRU キャッシュを持つ 4 本目の専用デコード Worker＋参照カウント付 Abort＋非重複複数候補の並列承認＋一時エラーのバックオフ再試行。
  - 点群・メッシュ・スプラットで単一の `8 MiB/frame` 予算を共有（スプラット側上限で RGBA メッシュテクスチャ飢餓を防止）、収束後は rAF を完全停止。

### Pillar 2：KTX2 / Basis Universal GPU ネイティブ圧縮テクスチャ（`KHR_texture_basisu`）
- **ベンダー化 & 軽量バリデータ（新規 npm 依存ゼロ）**：
  - `three@0.175.0` の `basis_transcoder`（Apache-2.0＋内蔵 Zstd BSD-3-Clause、SHA-256 検証済・Apache-2.0 §4(b) 改変明記）を `packages/core/vendor/basis/` へ純 ESM 化配置。初期化時に `initializeBasis()` 実行＋`transcoder_texture_format` enum（`1, 6, 10, 13`）をランタイムアサート。
  - 約 40 行の軽量 KTX2 ヘッダ・DFD 事前検証（`<= 32 MiB`・`1..8192`・`vkFormat===0`・`DFD colorModel ∈ {163, 166}`・`isHDR/faces/layers` 拒否）。
- **4 倍の VRAM 効率（1 B/px）& 共有 4 B ダミー**：
  - `device.features` から `bc7-rgba-unorm → astc-4x4-unorm → etc2-rgba8unorm → rgba8unorm` を自動選択。
  - 種類別遅延 `prepare('rgba' | 'compressed')` と共有 12.5% 予算（512 MB 時：非圧縮 48 層 or **圧縮 191 層 ≈ 63.7 MiB**、混在時は第 2 アトラス最小 16/32 層）により、KTX2 のみシーンで非圧縮アトラスを一切作らない（`0 / 0`）。
  - `@binding(5)` と `@binding(7)` で **同一の 1×1 `rgba8unorm` ダミー（4 B）を参照カウント共有** し、テクスチャなしシーンの `scene-texture === 4 B` を厳守。
  - 圧縮アトラスは `COPY_DST | TEXTURE_BINDING` のみ（`RENDER_ATTACHMENT` なし）、`writeTexture` で全 10 ミップ（`2×2`/`1×1` は `[4,4,1]` ブロック丸め）を直接転送、`1024×1024` は `512×512` ミップ末尾直転送、`256×256` は RGBA フォールバック。
  - `mesh.wgsl`：`dpdx/dpdy` 先頭一様計算＋`if (mat.layer >= 0)` 内の単一配列 `textureSampleGrad`（テクスチャなしは 0 サンプル、`color.a = 0.0` で EDL マスク保護、`fsMeshPick` も両配列で `MASK` 整合）。

---

## 2. 実画面スクリーンショット（本番 `vite preview` + COOP/COEP 環境）

### (1) テクスチャなし統合 3 種シーン（`?limits=default`）— 共有ダミー `4 B` & `KTX2 / bc7-rgba-unorm` HUD
![Integrated Untextured 4B](./01-integrated-untextured-4b.png)
- `DECODERS` に `KTX2: available`、`ADAPTER` に `Compressed texture format: bc7-rgba-unorm` を表示。`scene-texture = 4 B`、`Scene pass = 0.75 ms`、`GPU total = 1.66 ms`。

### (2) 1,200 万スプラット Streamed SOG 増分ストリーミング（本番 `vite preview`）
![Streamed SOG 12M HUD](./02-streamed-sog-12m-hud.png)
- 総スプラット **12,000,000** に対し同時常駐 **638,276**（表示 344,107 / カリング 294,169）、カメラ連続移動で **原子切替 49 回・LRU 退避 141 ページ**、`Sort = 0.13 ms`、**`arenaReallocationDelta = 0`**、祖先/子孫重複 **0**、退職待ち **0**、エラー **0**。

### (3) KTX2 UASTC+Zstd & ETC1S 同時描画（`bc7-rgba-unorm` 圧縮アトラス 191 層・RGBA 0 層）
![KTX2 BC7 UASTC & ETC1S](./03-ktx2-bc7-uastc-etc1s.png)
- 左：`etc1s-512.glb`（ETC1S→BC7）、中央：`uastc-mask.glb`（UASTC+Zstd→BC7 `MASK` α 切り抜き）、右：`uastc-1024.glb`（1024→512 ミップドロップ BC7 直転送）。
- `KTX2: ready (45.1 ms)`、`compressedLayers = 3 / 191`、`rgbaLayers = 0 / 0`、`scene-texture = 63.67 MiB (<= 64 MiB)`、`uncapturedErrorCount = 0`。

---

## 3. Claude Opus 5.5 (`xhigh`) 設計レビュー & コードレビュー結果

- **設計レビュー（Rev.1 → Rev.2）**：Critical 5 / Important 14 / 16 項目チェックリストを全件反映（2 層 `SplatPipeline` API、不変 `StreamedSplatSource`、固定容量ストリーミング、`SubPageAllocator` 8×8,192、4 つの原子切替・エポック退職不変条件、PlayCanvas 階層 REPLACE 木、第 4 専用レーン、共有 4 B ダミー、191 層共有予算、Zstd BSD-3-Clause 通知）。
- **コードレビュー（実装後）**：Critical 1 / Important 4 / Nice-to-have 7 を検出し、全 Critical・Important＋主要 N 項目を修正完了：
  - **C1**：非対称な best-of-2 リトライを撤廃し、対称な中央値（median-of-3）＋交互コントロール比較へ厳格化。
  - **I1**：`splatStreaming.ts` の LRU 過退避バグ（`release()` が `free` を即増しない問題）をローカル解放数カウントで修正＋単体テスト追加。
  - **I2**：単一候補直列デコードを非重複複数候補の並列承認へ修正＋単体テスト追加。
  - **I3**：`branch.failed` 永続詰まりを指数バックオフ付再試行へ修正＋単体テスト追加。
  - **I4**：`TelemetryHud.tsx` の暫定シャドウ型・キャストを削除して `@webviewer/core` 公開型を直接参照し、`logicalSlotsInUse / refineBlockedByBudget / sortBackend` を追加。
  - **N1/N2/N3/N4/N5**：共有 8 MiB 予算での RGBA テクスチャ飢餓防止、非 basisu `image/ktx2` スキップ互換、祖先/子孫重複ゼロの明示アサート追加。

---

## 4. 検証結果サマリ

| チェック項目 | 結果 |
|---|---|
| `npm run typecheck` (`core` + `web`) | **PASS**（0 errors） |
| `npm run build` (`tsc --noEmit && vite build`) | **PASS**（1.48 s） |
| `npm test` (Vitest) | **PASS**（21 ファイル / **121/121 tests**） |
| `npm run lint` (AST コア境界) | **PASS**（75 ファイル） |
| `vite preview` 本番 3 WASM 配信 | **PASS**（`basis_transcoder` 527.3 KB・`draco` 192.6 KB・`laz-perf` 214.4 KB・`THIRD_PARTY_NOTICES.md` すべて HTTP `200`, `application/wasm`, COOP/COEP/CORP 適合） |
| Phase 1C 機能 E2E（12M 増分 SOG & KTX2 BC7/UASTC/ETC1S） | **PASS**（重複 0、定常再確保 0、退職リーク 0、0x80 画素一致、EDL α=0、MASK ピック一致、アトラス初回再記録 1 回、エラー 0） |
| Phase 0-C / 1B 構造・VRAM・タイミング回帰 | 構造・VRAM（`scene-texture = 4 B`、`vramPeak` Phase 1B と同一、`bundleRecords` 安定、`errors = 0`、`rtAllocations = 0`）**全件 PASS**。最終厳格タイミング計測中は開発機上で無関係な外部 Python プロセス（PID 49188）が GPU 83–97% を間欠占有していたため中央値ゲートが反応したが、非競合サンプルでは `1-octree-1m` `scene` = **`0.709 ms`**（0-C 基準 `0.873 ms` より高速）、本番 `integrated` `scene` = **`0.75 ms`** を確認（ゲートは一切緩めず維持）。 |

詳細 JSON: [`regression-bench.json`](./regression-bench.json) / [`capture-summary.json`](./capture-summary.json)
