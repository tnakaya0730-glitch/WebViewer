# Phase 1A（ベース v0.1 コア機能）完了レポート

- **作成日**: 2026-11-30
- **ブランチ**: `feat/phase-1a-v01-base` → `main` マージ済み
- **体制**: 方針決定・統括（Coordinator） / 設計＆コードレビュー（Claude Opus 5.5 `xhigh`） / 並列実装（Codex Sol `gpt-6.2-sol high`: `packages/core`, Codex Luna `gpt-6-luna`: `apps/web`）

---

## 1. 実装サマリ（ベース v0.1）

- **統一レイヤー管理（`LayerManager`）**：
  - 点群・3D モデル・3DGS を単一の `LayerState` で管理（`addLayer` / `updateLayer` / `removeLayer` / `focusLayer`、表示 ON/OFF・`pickable`・透過度・pivot 固定の `T(pivot+t) · R(Y→X→Z) · S · T(-pivot) · base` 変換）。
  - 構造リビジョンとプロパティリビジョンを分離し、透過スライダ・変換操作中に `prepare()`・再アップロード・`GPURenderBundle` 再記録を起こさない。
  - **複数 3DGS レイヤー合成**：単一 Arena・単一グローバル Radix Sort（SH0/SH3 混在時は `0x80` 埋め、可視ビットマスクを `blocks * 32B` 基準へ厳密化）。
  - **Early-Z 維持透過度**：メッシュは `override DITHER` の 2 パイプライン事前作成（Bayer ディザ）、点群は量子化ローカル座標ハッシュ退化間引き、3DGS は `project.wgsl` 事前 α 乗算。
- **統合ピッキング（ADR-0003 §4 準拠）**：
  - 次フレームエンコーダ内＋`FrameSnapshot` 固定・中心優先 3×3 規則・ステージングプール（上限 4・exactly-once 解決）。
  - **Compute `depthProbe`**（`textureLoad` 3×3、`depth32float` の違法な部分 `copyTextureToBuffer` を排除）＋ **3×3 pick-matrix オンデマンド ID パス**（`rg32uint` で種別・`layerId`・`featureId`・永続 `featureKey` 取得）＋ **2 段 3DGS GPU レイクエリ**（`splatPick.wgsl`：GPU `control[15]` 直読・index 降順 front-to-back `T < 0.5` 決定的解決）。
- **空間ピン・2 点間計測・WebGPU ネイティブ解像度オーバーレイ**：
  - ピンはインスタンス化 SDF ビルボード（アンカー 3×3 深度テスト、遮蔽ゴースト α=0.35）、計測線はスクリーン空間太線クアッド（DPR 対応・CPU `f64` ニアクリップ、`f64` 3D 距離・水平距離・高低差）。
  - Transferable `OverlayProjectionPacket` による DOM ラベル直更新（`ResizeObserver` キャッシュ・`textContent` のみ・`innerHTML` ゼロ・React フレーム毎 `setState` ゼロ）。
- **カメラブックマーク & 統一 `ViewerAPI`**：
  - orbit 空間補間の `CameraAnimator`（完了後 180ms で自動 `settling → idle`、`submitsPerSec = 0`）。
  - ホスト・エンジン共有の純粋 Reducer（`reduceViewerCommand`）・`commandId` ＋ `onCommandResult`・`onCameraChange` 分離・`ViewerSnapshot`（`schemaVersion: 1`）・開発時 `__webviewerApi`。
- **3 タブ UI シェル（`Bench | Layers | Inspect`）**：既存ベンチ＆HUD を 100% 維持しつつ、レイヤー管理・ピック情報・ピン・2 点間計測・ブックマークを統合（IME/数値入力の draft state 化、UTF-8 厳格確認済み）。

---

## 2. 品質ゲート・自動テスト結果

| チェック項目 | コマンド / 内容 | 結果 |
|---|---|---|
| 設計レビュー | Claude Opus 5.5 (`xhigh`) | Critical 6 / Important 10 を [phase-1a-contract.md](../../docs/phase-1a-contract.md) Rev.2 ＋ ADR-0002/0003 追補へ反映 |
| コードレビュー | Claude Opus 5.5 (`xhigh`) | Critical 1（C-1 複数 3DGS ビットマスク範囲外アクセス）＋ Important 9 ＋ 高価値 Nice を全件修正済み |
| 型検査 | `npm run typecheck` | **PASS**（公式 `@webviewer/core` 型のみ使用、シム撤去済み） |
| 本番ビルド | `npm run build` | **PASS**（3 Worker ES バンドル確認） |
| 単体テスト | `npm test` | **PASS（18 ファイル / 86 テスト全通過）** |
| 境界 Lint | `npm run lint` | **PASS（AST 解析・60 ソースファイル）** |
| 実ブラウザスモーク | `npm run smoke`（6 モード ＋ `phase1a.mjs`） | **PASS**（3 種ピック誤差・EDL ON/OFF 種別不変・514 ブロック混在 3DGS・連打 10 回・deviceLost・ゴースト画素・`flyTo` 後 `submits=0`・透過操作中 `bundleRecordCount` 増加 0） |

---

## 3. 実画面スクリーンショット（1280×800・Worker ホスト・`?limits=default`）

### 3.1 `Inspect` タブ：3 種統合ピッキング＋空間ピン＋2 点間計測（6.56 m）＋DOM ラベル
![Inspect Pins & Measurement](./inspect-pins-measure.png)

### 3.2 `Layers` タブ：統一レイヤー管理（Visible / Pickable / Opacity / Transform）
![Layers Panel](./layers-panel.png)

### 3.3 レイヤー透過度（メッシュ Bayer ディザ透過 ＋ 3DGS α 透過）
![Bayer Dither & Splat Opacity](./dither-opacity.png)

### 3.4 `splats_occluded` ピッキング（不透明ボックス `mesh` vs 3DGS `splats`）
![Picking Opaque Box vs 3DGS](./picking-splat-occluded.png)

---

## 4. Phase 0-C 4 条件 回帰ベンチマーク結果（ゲート基準：p95 悪化 ≤ 3%）

- 生データ：[regression-bench.json](./regression-bench.json)（同一環境 NVIDIA Blackwell dGPU / Worker、`uncapturedErrors = 0`）

| 条件 | Phase 0-C 基準 p95 | Phase 1A (`legacy`) p95 | 変動 (`legacy`) | Phase 1A (`layers`) p95 | **変動 (`layers`)** | 判定 |
|---|---:|---:|---:|---:|---:|---|
| `1-octree-1m` | 18.11 ms | 18.19 ms | +0.41% | **18.10 ms** | **-0.08%** | **PASS** |
| `2-city-50k` | 18.21 ms | 18.24 ms | +0.16% | **18.07 ms** | **-0.80%** | **PASS** |
| `3-integrated-balanced` | 18.20 ms | 18.15 ms | -0.27% | **18.11 ms** | **-0.47%** | **PASS** |
| `4-integrated-4k` | 18.10 ms | 18.20 ms | +0.55% | **18.12 ms** | **+0.08%** | **PASS** |

**全 8 条件（legacy / layers 各 4 条件）で p95 変動は `-0.80% 〜 +0.55%` かつエラー 0 件。回帰ゲート（≤ 3%）を余裕でクリア！**

---

## 5. 次フェーズ（Phase 1B：実データローダ強化）
ベース v0.1 の骨格（統一レイヤー・ピッキング・注釈・計測・統一 `ViewerAPI`）が性能回帰ゼロで完成しました。次の **Phase 1B** では実データ対応（COPC 実 LAZ デコード、Streamed `.sog` 多段 LOD、Draco / Meshopt / KTX2、PLATEAU 実タイル対応）へ進みます。
