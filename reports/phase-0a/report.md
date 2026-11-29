# Phase 0-A 完了レポート（WebGPU 最小基盤 ＋ ベンチマーク HUD）

- **作成日**: 2026-11-30
- **対象コミット**: `047216c`（設計ドキュメント・ADR）、`23970b7`（Phase 0-A 実装）
- **体制**: 方針決定・統括（Coordinator） / 設計＆コードレビュー（Claude Opus 5.5 `xhigh`） / 並列実装（Codex Sol `gpt-6.2-sol high`: `packages/core`, Codex Luna `gpt-6-luna`: ルート＋`apps/web`）

---

## 1. 実装サマリ

- **モノレポ構成**：`packages/core`（DOM/React 非依存、WebWorker `tsconfig`＋AST 境界チェッカー）＋ `apps/web`（React + Vite、COOP/COEP ヘッダ設定済み）
- **WebGPU コア基盤**：
  - ケイパビリティ検出（`powerPreference`、`isFallbackAdapter`、`requiredLimits` 引き上げ、`?limits=default` 強制対応）
  - `GpuResourceTracker` による全 GPU バッファ/テクスチャ計上＋`pushErrorScope('out-of-memory')`
  - `device.lost` 時の全リソース再生成＆自動復帰（`onCapabilities` / `onFatal` 通知含む）
  - **Reversed-Z**（clear `0.0` / `depthCompare: 'greater'` / 無限遠 far / `depth32float` / `sampleCount = 1`）
  - **内部解像度スケール**（最大サイズ 1 回確保・viewport 縮小＋アップスケールによりスケール切替時の RT 再確保 0 回）
  - **オンデマンド描画スケジューラ**（操作停止後 0.5 秒以内に `submit = 0/s`・rAF 停止、`Continuous` ベンチモード対応）
  - **RenderHost 抽象化**（`Worker + OffscreenCanvas` 既定、`Main` 自動フォールバック）
  - **`Camera64`（f64）＋ `ChunkTransform`（f64 アフィン→CPU RTC→`f32` 3×4 StorageBuffer `ChunkTable`）**
  - **3 本リング非ブロッキング `timestamp-query`**（未対応時は `onSubmittedWorkDone` 代替計測）＋ DOM 直更新 4Hz テレメトリ HUD

---

## 2. 品質ゲート・自動テスト結果

| チェック項目 | コマンド | 結果 |
|---|---|---|
| 型検査 | `npm run typecheck` | **PASS**（core WebWorker / core host / web すべて 0 エラー） |
| 本番ビルド | `npm run build` | **PASS**（`render.worker` ES バンドル含む） |
| 単体テスト | `npm test` | **PASS（5 ファイル / 19 テスト全通過）** |
| 境界 Lint | `npm run lint` | **PASS（AST 解析・23 ソースファイル）** |
| 実ブラウザ WebGPU スモーク | `npm run smoke` | **PASS**（`worker` / `main (default limits 500万点・5万箱)` / `fallback` 全 0 エラー、device 復帰確認済み） |
| Claude Opus 5.5 コードレビュー | 設計＋実装 2 段階 | **Critical 0 / Important 11 件すべて修正反映済み** |

---

## 3. 実画面スクリーンショット（1280×800・Worker ホスト・COOP/COEP `isolated`）

### 3.1 頂点プリング点群（300 万点・0.75x・3 ドローコール・Scene GPU 2.06 ms）
![Point Cloud 3M](./points-3m.png)

### 3.2 インスタンス箱（50,000 個・0.75x・3 ドローコール・Scene GPU 0.17 ms）
![Instanced Boxes 50k](./boxes-50k.png)

### 3.3 1e7 m（10,000 km）オフセット・20×20 mm グリッド（RTC ON vs 素朴 f32）
- **RTC ON**（1mm 刻み 21 本が明瞭に解像、ブレなし）：
![Jitter RTC ON](./jitter-rtc.png)

- **RTC OFF（素朴 f32）**（精度崩壊で形状消失）：
![Jitter Naive f32](./jitter-naive.png)

### 3.4 5 km 先・1 cm 間隔の Z ファイティング検証（Reversed-Z + `depth32float`）
![Z-Fight 5km 1cm](./zfight.png)

---

## 4. 実測ベンチマーク結果（開発機ベースライン）

- **生データ**：[benchmark-points-3m.json](./benchmark-points-3m.json)
- **条件**：`?bench=orbit&scene=points&points=3e6&scale=0.75&host=worker&warmup=3&duration=10`（1280×800）
- **計測環境**：`nvidia / blackwell`（開発機 dGPU、Worker ホスト、`crossOriginIsolated: true`）

| 指標 | 実測値 | 備考 |
|---|---|---|
| 総フレーム数（10秒） | **572 frames** | 連続オービット描画 |
| フレーム時間 p50 / p95 / p99 | **17.44 ms / 18.16 ms / 18.49 ms** | 60Hz VSync 張り付き |
| 33 ms 超過フレーム数 | **0** | スパイクなし |
| Scene パス GPU 時間（p50 / p95） | **1.94 ms / 3.32 ms** | 300 万点クアッド描画 |
| Upscale / Overlay GPU 時間（p50） | **0.012 ms / 0.003 ms** | ほぼゼロオーバーヘッド |
| ピーク VRAM 推定 | **53.59 MB** | 300 万点＋RT＋ChunkTable 合計 |
| メインスレッド `longtask`（>50ms） | **0 件**（対応あり） | Worker 分離が機能 |
| `uncapturederror` | **0 件** | エラーなし |

---

## 5. 残タスク（ハードウェア依存・次フェーズ）

- **内蔵 GPU 基準機での実測**：本レポートのベンチマークは開発機 dGPU（NVIDIA Blackwell）でのベースライン。Iris Xe / AMD 680M・780M（IMR）および Apple Silicon（TBDR）での p95・0.5x スケール削減率・10 分耐久試験は別途実機で実施予定。
- **次フェーズ（Phase 0-B）**：最難関の **3DGS 前処理コンピュート ＋ Reduce-then-scan LSD GPU Radix Sort ＋ ラスタライズ** 単体ベンチマーク（ADR-0001 / ADR-0002 準拠）へ進む。
