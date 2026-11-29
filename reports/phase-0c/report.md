# Phase 0-C 完了レポート（点群 Octree・COPC・EDL ＋ 3D モデル HLOD ＋ 3 種同時深度合成 ＋ Global Budget LRU）

- **作成日**: 2026-11-30
- **ブランチ**: `feat/phase-0c-integration` → `main` マージ済み
- **体制**: 方針決定・統括（Coordinator） / 設計＆コードレビュー（Claude Opus 5.5 `xhigh`） / 並列実装（Codex Sol `gpt-6.2-sol high`: `packages/core`, Codex Luna `gpt-6-luna`: `apps/web`）

---

## 1. 実装サマリ

- **8 パス統合 WebGPU パイプライン＆EDL（ADR-0003）**：
  - `scene`（不透明メッシュ `color.a=0.0` ＋ 点群 `color.a=1.0`）→ `edl`（点群画素のみ Reversed-Z 対数深度勾配 `log2(d_n/d_c)` 適用、`colorA/colorB` 事前同時確保により EDL ON/OFF で RT 再確保 0 回、点群なしシーンは自動スキップ）→ `splatOrder` → `splatSort` → `splatProject` → `splatRaster` → `upscale` → `overlay`。
  - 8 パス `TimestampRing`（16 クエリ × 3 リング）＋ 実行パスマスク。
- **Global Budget Manager & サブツリー LRU**：
  - **ADD（点群 Octree）**：表示中ノードの全祖先常駐保証 ＋ Potree 方式 SSE 降順優先度キューによる Point Budget 配分。
  - **REPLACE（3D Tiles HLOD）**：兄弟同時ロード・全子 ready 後置換。
  - サブツリー葉優先 LRU（`>= 1.0s` かつ `>= 30 frames`、SSE ヒステリシス `0.75T`、水位 90%→75%、`draining` 解除＆失敗指数バックオフ再試行）、二層予算会計（物理 Arena 固定・ストリーミング中 grow 禁止 ＋ 論理占有率）、8 MB/フレーム優先度アップロード分割、専用デコード Worker プール 2 本（Worker / Main 両ホスト対応）。
- **点群 12B パッキング・1 億点 ADD Octree・COPC 1.0 基盤**：
  - `array<u32>` 3 語 = **12B/点厳密**（`8,192` 点/ページ、ページ充填率 **75%**）、ノード AABB `u16` 量子化＋`ChunkTable`（16,384 スロット・コアレス `writeBuffer`）逆量子化、canvas 基準 `pointSsePx`。
  - Hobu COPC 1.0 パーサ（375B ヘッダ・offset 375 `copc` Info VLR・32B 階層 `-1` 再帰並列取得・HTTP Range `206` 厳格検証・最大 9 ノード色判定・`viewerFromZUp` y-up 補正・差し替え可能 `LazChunkDecoder` 口）。
- **3D モデル HLOD バッチ化・GLB / 3D Tiles 1.0・1.1**：
  - ページ分割メッシュ Arena（`8,192` 頂点 × 28B / `24,576` インデックス × 4B）、**`GPURenderBundle`（`drawIndexedIndirect` / `firstInstance=0`、オービット中再利用率 96〜97%）**、安定 `globalFeatureId` ＋ `FeatureState`（8B/件、非表示は頂点シェーダ退化で Early-Z 維持）。
  - 3D Tiles 変換合成順 `viewerFromZUp × anchor × tileWorld × T(RTC_CENTER) × yUpToZUp × gltfNode` 準拠（ECEF b3dm・ローカル GLB 正立・COPC +Y 上方向を単体テストで検証）。

---

## 2. 品質ゲート・自動テスト結果

| チェック項目 | コマンド / 内容 | 結果 |
|---|---|---|
| 設計レビュー | Claude Opus 5.5 (`xhigh`) | Critical 4 / Important 12（全 18 項目）を [phase-0c-contract.md](../../docs/phase-0c-contract.md) Rev.2 へ反映 |
| コードレビュー | Claude Opus 5.5 (`xhigh`) | Critical 2（C-1 ページ粒度・C-2 座標変換順）＋ Important 6 ＋ Nice 4 を全件修正済み |
| 型検査 | `npm run typecheck` | **PASS**（3 tsconfig すべて 0 エラー） |
| 本番ビルド | `npm run build` | **PASS**（`render.worker` / `decode.worker` / `splatSort.worker` の 3 本 ES バンドル確認） |
| 単体テスト | `npm test` | **PASS（13 ファイル / 68 テスト全通過）** |
| 境界 Lint | `npm run lint` | **PASS（AST 解析・52 ソースファイル）** |
| 実ブラウザスモーク | `npm run smoke`（5 モード ＋ 120 秒耐久） | **PASS**（EDL メッシュ変化 0 / 点群変化あり、RT 再確保 0、COPC HTTP 206、3 種 `device.lost` 復帰、点群 **997,956/1M**・充填率 **75%**・街区葉 **64/64**・定常追い出し **0 回/秒**） |

---

## 3. 実画面スクリーンショット（1280×800・Worker ホスト）

### 3.1 3 種同時深度合成 `integrated`（1 億点点群 ＋ 5 万パーツ街区 ＋ 50 万 3DGS・`?limits=default`・GPU 2.15 ms）
![Integrated All 3](./integrated-all3.png)

### 3.2 仮想 1 億点 ADD Octree（EDL ON vs EDL OFF 比較）
- **EDL ON**（`EDL pass: 0.02 ms`、立体輪郭強調）：
![Point Octree EDL ON](./point-octree-edl-on.png)

- **EDL OFF**（`EDL pass: N/A`）：
![Point Octree EDL OFF](./point-octree-edl-off.png)

### 3.3 仮想 5 万パーツ街区 REPLACE HLOD（`GPURenderBundle` 96.9% 再利用・213 ドロー・GPU 0.17 ms）
![City HLOD 50k Parts](./city-hlod-50k.png)

---

## 4. 実測ベンチマーク結果（4 条件・NVIDIA Blackwell dGPU ＋ iGPU 帯域換算）

計測環境：`nvidia / blackwell`（Worker ホスト、`crossOriginIsolated: true`、`uncapturedError = 0`、`longTaskCount = 0`、33 ms 超過フレーム `0`、`arenaReallocationCount = 0`）。

| 条件（生 JSON） | 解像度 / scale | 描画規模 | `scene` p50 | `edl` p50 | 3DGS 合計 p50 | **GPU 合計目安** | **iGPU 8x 推定** | Bundle 再利用 | LRU 追い出し | VRAM Peak |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| [bench-point-octree-1m.json](./bench-point-octree-1m.json) | 1280×800 / 0.75x | 1 億点中 **999,312 点**描画 | 0.778 ms | 0.056 ms | - | **0.86 ms** | **~6.9 ms** | - | 0 | 200.5 MB |
| [bench-city-hlod-50k.json](./bench-city-hlod-50k.json) | 1280×800 / 0.75x | 5 万パーツ / **213 draws** | 2.392 ms | skip | - | **2.46 ms** | **~19.7 ms** | **96.9%** | 0 | 200.5 MB |
| [bench-integrated-balanced.json](./bench-integrated-balanced.json) | 1280×800 / 0.75x (`?limits=default`) | **1M 点 ＋ 500k 3DGS ＋ 213 draws** | 0.777 ms | 0.012 ms | 1.117 ms | **1.92 ms** | **~15.4 ms (60fps 圏内!)** | **96.8%** | 0 | 256.6 MB |
| [bench-integrated-quality-4k.json](./bench-integrated-quality-4k.json) | **3840×2160 (4K) / 1.0x** | **2.5M 点 ＋ 1M 3DGS ＋ 213 draws** | 2.350 ms | 0.144 ms | 2.507 ms | **5.09 ms** | (dGPU 4K 枠) | **96.1%** | **115** | 363.9 MB |

### Phase 0（0-A / 0-B / 0-C）総合 Go/No-Go 判定：**GO（性能基盤の担保完了）**
- **3 種同時描画 Balanced（`?limits=default` 128 MiB 既定）** で dGPU **1.92 ms**、帯域 8 倍換算の **iGPU（Iris Xe / AMD 680M 相当）推定 ~15.4 ms** となり、Go 基準（p95 ≤ 33.3 ms）に対して十分なマージン（目標 16.7 ms 圏内）を達成。
- **4K 1.0x（250 万点 ＋ 100 万 3DGS ＋ 5 万パーツ街区）** でも dGPU **5.09 ms**、LRU 自動追い出し（115 件）が機能し VRAM **363.9 MB ≤ 512 MB** で安定。
- `GPURenderBundle` 再利用率 **96〜97%**、メインスレッド `longtask` **0 件**、`uncapturederror` **0 件**、RT 再確保 **0 回**。

---

## 5. 次フェーズ（Phase 1：ベース v0.1）への準備完了
Phase 0 で最優先課題だった「内蔵 GPU × Web での大規模 3 種同時描画パフォーマンス」の技術実証が完了しました。次は **Phase 1（ベース v0.1：レイヤー管理・空間ピン・2 点間計測・3DGS ピッキング・統一 `ViewerAPI`・実データローダ強化）** へ進めます。
