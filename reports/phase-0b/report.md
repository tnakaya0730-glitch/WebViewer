# Phase 0-B 完了レポート（3DGS 前処理 ＋ GPU Radix Sort ＋ Early-Z ラスタライズ ＋ CPU 比較）

- **作成日**: 2026-11-30
- **ブランチ**: `feat/phase-0b-3dgs` → `main` マージ済み
- **体制**: 方針決定・統括（Coordinator） / 設計＆コードレビュー（Claude Opus 5.5 `xhigh`） / 並列実装（Codex Sol `gpt-6.2-sol high`: `packages/core`, Codex Luna `gpt-6-luna`: `apps/web`）

---

## 1. 実装サマリ

- **Arena / Page / Chunk アロケータ（ADR-0001）**：1 ストリーム = 1 Arena（必要ページ数ベース動的拡張、65,536 要素/ページ、256B アライン、エポック遅延論理解放）。`?limits=default`（128 MiB）で 250 万スプラット（SH0）が動作し、SH3 上限（2,752,512 件）超過時は SH0 へ自動格下げ。
- **3DGS 統一パッキング（ADR-0002）**：Stream A（16B）＋ Stream B（16B: smallest-three `2-10-10-10`, f16 logScale）＋ オプション Stream C（SH3 48B 係数主導 `[k][rgb]`）。全ステージ **Storage Buffer ≤ 7/8 本・Uniform ≤ 4/12 本**、`shader-f16` 非依存（`unpack2x16float` コア機能のみ）。
- **永続 `sortedRefs` パイプライン＆間引き整合性**：
  - ソート実行フレーム：`cullCount`（保守的球-視錐台判定）→ `scanBlocks`（2 段、上限 4.19M）→ `compact` → **Reduce-then-scan 8bit LSD GPU Radix Sort**（1bit split × 8 並列 `atomicOr` 安定ランク、digit-major ヒストグラム、indirect 65,535 クランプ 2D 分割、ping-pong 確定出力）→ `splatProject`（24B `ProjectedSplat`、`cutoffEff` 縁切り、Inria 準拠 SH3 レジスタ一括読込）→ `splatRaster`（別 RenderPass、`depthReadOnly: true` Reversed-Z Early-Z、`triangle-strip` 4 頂点 `drawIndirect`、premultiplied over）。
  - 間引きフレーム（30Hz）：`splatOrder / splatSort` を完全スキップし、前回確定 `sortedRefs` を使って `splatProject → splatRaster` のみ実行（実ブラウザ画素検証 **PSNR 78.17 dB**）。
- **専用 CPU ソート Worker（公平比較ベースライン）**：`MessageChannel` ＋ `SharedArrayBuffer` で非同期に同一カリング・同一キー写像を実行し、GPU と同一の `splatProject → splatRaster` 経路で描画。
- **PLY / SPZ ローダ**：`Blob` 直接渡し、`file.size > 500MB` / `> 3,000,000` スプラット事前拒否、binary PLY 動的オフセット＆SH 転置、Niantic SPZ v2/v3（gzip `DecompressionStream`・独立ゴールデンフィクスチャ照合）、`ChunkTransform` による座標系吸収、`onAssetLoad` イベント通知。
- **7 パス `TimestampRing` & 3DGS UI/HUD**：`scene / splatOrder / splatSort / splatProject / splatRaster / upscale / overlay` の実行パスマスク付き計測、オーバードロー倍率・`orderMsP50`・`.ply`/`.spz` D&D 対応。

---

## 2. 品質ゲート・自動テスト結果

| チェック項目 | コマンド / 内容 | 結果 |
|---|---|---|
| 設計レビュー | Claude Opus 5.5 (`xhigh`) | Critical 4 / Important 11（全 18 項目）を [phase-0b-contract.md](../../docs/phase-0b-contract.md) Rev.2 へ反映 |
| コードレビュー | Claude Opus 5.5 (`xhigh`)（6,600 行・WGSL 7 本精読） | **Critical 0 / Important 6** → 6 件＋高速化 Nice すべて修正済み |
| 型検査 | `npm run typecheck` | **PASS**（core WebWorker / core host / web 0 エラー） |
| 本番ビルド | `npm run build` | **PASS**（`render.worker` ＋ `splatSort.worker` ES バンドル確認） |
| 単体テスト | `npm test` | **PASS（9 ファイル / 40 テスト全通過）** |
| 境界 Lint | `npm run lint` | **PASS（AST 解析・32 ソースファイル）** |
| 実ブラウザスモーク | `npm run smoke`（4 モード） | **PASS**（Radix 順列の CPU 安定ソート完全一致・既定 limits 250万件・SH3 格下げ・間引き **PSNR 78.17 dB**・Early-Z・device 復帰） |

---

## 3. 実画面スクリーンショット（1280×800・Worker ホスト）

### 3.1 3DGS 100 万スプラット（GPU Radix 16bit / SH0 / 0.75x / GPU 2.45 ms）
![3DGS 1M Splats](./splats-1m.png)

### 3.2 3DGS 250 万スプラット（`?limits=default` 128 MiB 既定上限で動作）
![3DGS 2.5M Default Limits](./splats-2.5m.png)

### 3.3 不透明メッシュ ＋ 3DGS 深度合成（Reversed-Z Early-Z 遮蔽）
![3DGS + Opaque Early-Z Occlusion](./splats-occluded.png)

### 3.4 3DGS SH3（視点依存球面調和関数有効）
![3DGS SH3](./splats-sh3.png)

---

## 4. 実測ベンチマーク結果（6 条件・NVIDIA Blackwell dGPU ベースライン ＋ iGPU 帯域換算）

計測環境：`nvidia / blackwell`（dGPU 専用機、Worker ホスト、`crossOriginIsolated: true`、ウォームアップ 3 秒＋本計測 6 秒、`uncapturedError = 0`、`longTaskCount = 0`、33 ms 超過フレーム `0`）。

### 4.1 6 条件の実測サマリ

| 条件（生 JSON） | 解像度 / scale | スプラット数 | Sort | `splatOrder` p50 | `splatSort` p50 | **順序生成 `orderMs` p50** | `splatProject` p50 | `splatRaster` p50 | **GPU 合計目安** | Overdraw p50 | VRAM Peak |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| [bench-gpu-250k.json](./bench-gpu-250k.json) | 1280×800 / 0.75x | 250,000 | GPU | 0.126 ms | 0.250 ms | **0.375 ms** | 0.309 ms | 0.840 ms | **1.59 ms** | 35.4x | 27.9 MB |
| [bench-gpu-1m.json](./bench-gpu-1m.json) | 1280×800 / 0.75x | 1,000,000 | GPU | 0.125 ms | 0.316 ms | **0.441 ms** | 1.184 ms | 1.199 ms | **2.84 ms** | 52.9x | 88.1 MB |
| [bench-cpu-1m.json](./bench-cpu-1m.json) | 1280×800 / 0.75x | 1,000,000 | CPU Worker | - | - | **72.03 ms**（sort 71.23 + up 0.80） | 1.075 ms | 0.892 ms | 1.98 ms（GPU部） | 52.9x | 88.1 MB |
| [bench-gpu-2.5m.json](./bench-gpu-2.5m.json) | 1280×800 / 0.75x (`?limits=default`) | 2,500,000 | GPU | 0.220 ms | 0.728 ms | **0.948 ms** | 3.009 ms | 1.658 ms | **5.63 ms** | 83.8x | 203.3 MB |
| [bench-gpu-2.5m-throttle30.json](./bench-gpu-2.5m-throttle30.json) | 1280×800 / 0.75x (`30Hz 間引き`) | 2,500,000 | GPU | 0.220 ms* | 0.724 ms* | **0.944 ms***（50.3% skip） | 2.909 ms | 1.656 ms | **~5.15 ms avg** | 83.7x | 203.3 MB |
| [bench-gpu-2.5m-4k.json](./bench-gpu-2.5m-4k.json) | **3840×2160 (4K) / 1.0x** | 2,500,000 | GPU | 0.227 ms | 0.727 ms | **0.954 ms** | 2.961 ms | **3.932 ms** | **7.92 ms** | 30.9x | 258.7 MB |

\*間引き時は `splatOrder / splatSort` が 50.3% のフレームでスキップ（`sortsPerSec: 57.3 → 28.4`、`orderStalenessP95 = 1 frame`）。

### 4.2 重要な工学的知見と iGPU（帯域 8〜10 倍換算）Go/No-Go 分析
1. **GPU Radix Sort の圧倒的優位性**：100 万スプラット同一条件で **GPU `0.441 ms` vs CPU 専用 Worker `72.03 ms`（約 163 倍高速）**。CPU 側は非同期でも `11.5 sorts/sec`・`staleness p95 = 9 frames` となる一方、GPU 側は 250 万スプラットでも **`0.948 ms`（1 ms 未満）** で全フレーム追従（`staleness = 0`）。
2. **250 万スプラットの支配的ボトルネックはソートではなく `splatProject`（3.01 ms）と 4K 時の `splatRaster`（3.93 ms）**：
   - `splatOrder + splatSort`（0.95 ms）は iGPU 8 倍換算でも ~7.6 ms（30Hz 間引き時平均 ~3.8 ms）と非常に軽量。
   - 一方、`splatProject` は `sortedRefs` ランダム gather で 250 万件全可視を毎フレーム投影するため線形（100 万: 1.18 ms → 250 万: 3.01 ms）に伸びる。
3. **iGPU（Iris Xe / AMD 680M 相当、帯域比 ~8 倍）の推奨同時描画予算**：
   - **Performance（60fps 狙い）**：同時描画 **50〜75 万スプラット** ＋ `0.5x〜0.67x` ＋ 30Hz 間引き（推定 GPU **~12〜16 ms**）
   - **Balanced（30〜45fps Go ライン）**：同時描画 **100 万スプラット** ＋ `0.75x`（推定 GPU **~22.7 ms ≤ 33.3 ms Go 基準クリア**）
   - **dGPU / Quality〜Ultra 枠**：**250 万スプラット**（4K 1.0x でも RTX 5060 Ti で GPU 7.92 ms / 120fps 圏内）
   - ※合成シーンの Overdraw（53x〜84x）は実写 3DGS（通常 5x〜20x）より遥かに厳しいストレス条件のため、実データでは `splatRaster` はさらに軽くなる見込み。

---

## 5. 次のフェーズ（Phase 0-C）への引き継ぎ
- **Phase 0-C**：点群（COPC Octree / HTTP Range ストリーミング ＋ EDL）＋ 3D モデル（glTF / 3D Tiles 1.0・1.1 バッチ化）＋ 3DGS の **3 種同時深度合成＆Global Budget Manager（LRU 解放）** を実証する。
- **参照予定 OSS**：`copc.js` / `laz-perf` / Potree 2.0（点群・EDL）、NASA-AMMOS `3DTilesRendererJS`（3D Tiles 1.0/1.1 HLOD・LRU）、PlayCanvas Streamed SOG（将来 3DGS 多段 LOD）。
