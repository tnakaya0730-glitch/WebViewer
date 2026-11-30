# Phase 1B 完了レポート — 実データローダ強化

- **対象ブランチ**: `feat/phase-1b-real-loaders` → `main`
- **設計契約**: [`docs/phase-1b-contract.md`](../../docs/phase-1b-contract.md)（Rev.2）
- **外部ライセンス通知**: [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)（すべて MIT / Apache-2.0、`apps/web/dist/THIRD_PARTY_NOTICES.md` に全文同梱済）
- **計測環境**: Windows 11 / Chrome Headless WebGPU / NVIDIA Blackwell (RTX 5060 Ti, dGPU のみ・iGPU は 8x–10x 帯域換算 + 4K 1.0x で推定)

---

## 1. 実装サマリ（実データ 4 系統＋テクスチャ）

1. **COPC 実 LAZ デコード & `Blob.slice` ストリーミング**
   - `laz-perf@0.0.7`（Apache-2.0）WASM を `?url` → `fetch` → `wasmBinary` 注入で `decode.worker` 内に遅延ロード（`locateFile` 非依存）。
   - PDRF 6 / 7 / 8（Extra Bytes 含む）を復号し、既存の Z-up ノード AABB 量子化＋`pointTransform(..., zUp = true)` を維持（二重回転なし）。
   - ローカル `.copc.laz` の `URL.createObjectURL` を廃止し `blobRangeReader(blob)` による直接レンジ読込へ移行。ルート標本チャンクの再利用で二重復号を回避。非 COPC の通常 `.las`/`.laz` は明確な `'unsupported_format'` エラーを返却。
2. **PlayCanvas SOG v2 & Streamed SOG（`lod-meta.json` v1）**
   - 自前 `.sog` ZIP パーサ（EOCD 逆走査・ZIP64/暗号化/サブディレクトリ/重複名拒否・ローカルヘッダ再読込・`DecompressionStream('deflate-raw')` ストリーム計数 500 MiB / 256 エントリ爆弾防御・`Blob.slice`）。
   - **Worker WebGL2 ビット厳密 WebP 復号**（`UNPACK_PREMULTIPLY_ALPHA_WEBGL=0`, `UNPACK_COLORSPACE_CONVERSION_WEBGL=NONE`, `texImage2D` → FBO `readPixels`）。実 Chrome 検証で `alpha ∈ {0, 1, 2, 128, 252, 253, 254, 255}` の**全画素ビット完全一致**を実証（対照検証した Chrome `ImageDecoder` は低 α RGB で丸め誤差を確認）。
   - SOG v2 の実 WebP → Stream A/B/C デコード結果が、同一 PLY (`equivalent.ply`) と実ブラウザ上で完全一致することを確認。SOG v3 / `2dgs` は `'unsupported_format'` を明示返却。
   - `lod-meta.json` v1 のパース＋`environment` キャッシュ＋予算適合単一 LOD 選択（カメラ静止 500 ms デバウンス再選択、`9 → 3 splats` 切替実証）。
   - 3 本目の専用バルク `splat` デコード Worker を分離し、大規模 SOG 展開中でも COPC / 3D Tiles ストリーミングが停止しない構成を確立。
3. **glTF Draco / Meshopt 圧縮 & 入れ子 3D Tiles (`tileset.json`)**
   - `meshoptimizer@1.3.0`（MIT・ネイティブ ESM・`useWorkers()` 不使用）で `EXT/KHR_meshopt_compression`（`fallback: true` 複数バッファ・`OCTAHEDRAL` 等フィルタ・`KHR_mesh_quantization`・`KHR_texture_transform` 含む）を復号。
   - Google 公式 Draco 1.5.7 ブラウザ版（Apache-2.0、`packages/core/vendor/draco/` に純 ESM 化して配置）で `KHR_draco_mesh_compression`（`_BATCHID` / `_FEATURE_ID_n` 含む、デコード済頂点から origin 計算）を復号。
   - 入れ子外部 `tileset.json`：`externalState`（`unexpanded / loading / expanded / failed`）を導入し、`GlobalBudgetManager.traverse` の vacuous truth による REPLACE 穴を防止。親の ENU アンカー（`viewerFromWorld`）・累積 `transform`・`refine` を継承し、祖先パス循環ガード（ダイヤモンド参照許可）・深度 16・ノード 50,000・JSON 64 MiB・Abort → `unexpanded` 復帰を実装。ルート JSON のスニッフィング/パースもデコードレーンへ完全移管。
4. **32B 頂点・マテリアルテーブル・遅延 `texture_2d_array`・EDL マスク整合**
   - 頂点ストライド 28B → 32B（`w6` 上位 16bit に `matSlot`、`w7` に正規化 `unorm16×2` UV、アリーナ容量 `32/28` 倍）＋ 32B/entry マテリアルテーブル。
   - 起動時は **`1×1×1` ダミーテクスチャ（4 B）** のみ確保し、テクスチャなし 0-C シーンのテクスチャ VRAM 増をゼロに抑制。初回テクスチャ読込時のみ `512×512 × N`（512 MB 予算時 `N = 48` 層 ≈ 64 MiB、10 mip）を遅延確保し、`GPURenderBundle` 再記録はちょうど 1 回のみ。
   - `fsMesh` は常に `color.a = 0.0` を出力して EDL 点群マスクを破壊せず、`dpdx/dpdy` + `textureSampleGrad` で WGSL uniformity を維持、`fsMeshPick` も `textureSampleLevel(..., 0.0)` で `alphaMode: MASK` 切り抜きと完全一致。
5. **Web UI & 本番ビルド (`apps/web`)**
   - `.copc.laz` 二重拡張子・`.sog`・`meta.json`・`lod-meta.json`・`tileset.json` 対応のファイル選択/D&D/URL 入力。
   - `TelemetryHud`（DOM 直書き）へ `DECODERS`（`LAZ / Draco / Meshopt / SOG` の状態・初期化時間）、テクスチャ層使用量、外部タイルセット展開数を追加。アセット読込バナーに `format / formatVersion / compression / textureCount` を表示。

---

## 2. 実画面スクリーンショット（本番 `vite preview` + COOP/COEP 環境）

### (1) 統合 3 種シーン（`?limits=default`）＋ Phase 1B `Layers` パネル & `DECODERS` HUD
![Integrated Layers & Decoders HUD](./01-integrated-layers-hud.png)
- テクスチャなしシーンでは `scene-texture = 4 B`（1×1×1 ダミーのみ）を維持し、全デコーダが遅延初期化前（`available`）のまま待機。

### (2) 実データ 5 系統同時読込（COPC LAZ + Draco GLB + Meshopt テクスチャ GLB + SOG v2 + 入れ子 3D Tiles）
![All Real Loaders Ready](./02-real-loaders-all-ready.png)
- 本番バンドル（`vite preview`）上で 4 デコーダすべてが `ready` へ遷移（`LAZ 9.8 ms` / `Draco 6.8 ms` / `Meshopt 0.0 ms` / `SOG 63.9 ms`）、テクスチャアトラス `1/48` 層遅延確保、外部タイルセット `2` 件展開（深度 `2`）、`uncapturedErrorCount = 0`。

### (3) WebP `alphaMode: MASK` テクスチャ切り抜き（`mask.glb`）＋ Streamed SOG（`lod-meta.json`）
![WebP MASK & Streamed SOG](./03-webp-mask-and-streamed-sog.png)
- `EXT_texture_webp` の左半分（α=0）が `discard` され背後の Streamed SOG スプラットが透過表示・右半分（α=1, 0x80 グレー）が EDL 影響ゼロ（`color.a === 0`）で描画され、ピッキングでも左ミス・右ヒットを確認。

---

## 3. Claude Opus 5.5 (`xhigh`) 設計レビュー & コードレビュー結果

- **設計レビュー（Rev.1 → Rev.2）**: Critical 7 / Important 12 を検出し、Streamed SOG スキーマ（`lod-meta.json` v1 単一 LOD 選択）・Worker WebGL2 ビット厳密 WebP・遅延 `texture_2d_array` 予算式・EDL `color.a=0`・入れ子 `tileset.json` `unexpanded` 状態・Draco 1.5.7 ブラウザ版ベンダー化・`passGpuMs.scene` 回帰ゲートをすべて Rev.2 契約へ反映。
- **コードレビュー（実装後）**: Critical 1 / Important 4 / Nice-to-have 13 を検出し、Critical・Important 全件＋主要 Nice-to-have を修正完了：
  - **C1**: `lazDecoder.ts` の cross-workspace 型解決（`apps/web` `tsc --noEmit`）を明示型付けで修正。
  - **I1**: `addLayer` のルート JSON スニッフィング/パースをレンダー側スレッドからデコードレーンへ移管。
  - **I2**: Streamed SOG の `environment` メタ/データセットキャッシュおよび `level === current` 早期 return 順序を修正。
  - **I3**: `THIRD_PARTY_NOTICES.md` および `apps/web/public/THIRD_PARTY_NOTICES.md` へ `meshoptimizer` MIT 全文・Apache License 2.0 全文を自己完結同梱（SHA-256 一致確認済）。
  - **I4**: 実 WebP→SOG vs `equivalent.ply` ブラウザパリティ検証、Meshopt 非 `NONE` フィルタ E2E 検証、`webgl2` / `imageDecoder` 経路検証、`bundleRecordCount` 安定性検証を追加。
  - **N1/N2/N4/N5/N8/N9/N11/N12**: `ImageDecoder` `premultiplyAlpha: 'none'`、`KHR_texture_transform` 回転符号（Khronos 仕様整合）、8 MiB 予算到達時の再アーム、テクスチャ圧迫時のテクスチャ付タイル優先退避、`apps/web` 暫定キャスト削除、非 COPC `.las`/`.laz` 案内、ローカル `tileset.json` 明示拒否、Draco 0 面エラーコード、ASCII 記号統一を反映。

---

## 4. 検証結果 & Phase 0-C 4 条件回帰ベンチマーク

### テスト・ビルド・本番配信
| チェック項目 | 結果 |
|---|---|
| `npm run typecheck` (`core` + `web`) | **PASS**（0 errors） |
| `npm run build` (`tsc --noEmit && vite build`) | **PASS**（1.17 s） |
| `npm test` (Vitest) | **PASS**（19 ファイル / **106/106 tests**） |
| `npm run lint` (AST コア境界) | **PASS**（71 ファイル） |
| `npm run smoke` (Chrome WebGPU 全 7 モード) | **PASS**（`worker / main / fallback / phase0b / phase0c / phase1a / phase1b`） |
| `vite preview` 本番 WASM 配信 | **PASS**（`draco_decoder_gltf.wasm` 192.6 KB & `laz-perf.wasm` 214.4 KB：HTTP `200`, `application/wasm`, COOP `same-origin` / COEP `require-corp` / CORP `same-origin`） |
| WebP ビット厳密テスト (`alpha ∈ {0,1,2,128,252..255}`) | **PASS**（WebGL2 経路 **100% ビット一致**、SOG↔PLY パリティ 8/8 一致） |
| 0x80 テクスチャ & EDL マスク検証 | **PASS**（0x80 画素 10,082 px、全画素 `color.a === 0`、遅延アトラス再記録 1 回） |

### Phase 0-C 4 条件回帰ゲート（`layers` 経路・`?limits=default`）
詳細 JSON: [`regression-bench.json`](./regression-bench.json)

| 条件 | Frame p95 (0-C → 1B) | 変化 | `scene` GPU p95 (0-C → 1B) | 変化 | VRAM Peak (0-C → 1B) | `scene-texture` Peak | `bundleRecords` 安定 | エラー |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1-octree-1m` | 18.11 → **18.27 ms** | +0.86% | 0.873 → **0.730 ms** | **-16.3%** | 200.5 → 209.9 MiB | **4 B** | 0 (11 samples) | **0** |
| `2-city-50k` | 18.21 → **18.16 ms** | **-0.30%** | 2.819 → **2.019 ms** | **-28.4%** | 200.5 → 209.9 MiB | **4 B** | 16 (11 samples) | **0** |
| `3-integrated-balanced` | 18.20 → **18.13 ms** | **-0.36%** | 0.793 → **0.817 ms** | +3.06% | 256.6 → 266.0 MiB | **4 B** | 21 (15 samples) | **0** |
| `4-integrated-4k` | 18.10 → **18.18 ms** | +0.41% | 2.423 → **2.472 ms** | +2.06% | 363.9 → 373.3 MiB | **4 B** | 21 (12 samples) | **0** |

> すべての条件で Frame p95 ≤ +3%、`passGpuMs.scene` p95 ≤ +5%（+0.20 ms）、テクスチャなし時の VRAM 増分は 32/28 頂点アリーナ拡張分（+9.39 MiB）のみ、`scene-texture = 4 B`、RenderBundle 安定、`uncapturedErrorCount = 0`、`rtAllocationDelta = 0` を満たし **Phase 1B GO** 判定です。
