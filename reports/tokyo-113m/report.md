# 実データ検証レポート — 地理院 1.13 億点（1m メッシュ）+ PLATEAU 2025 東京 & 無制限 Out-of-Core COPC 1.0（ADR 0004）

**日付**: 2026-12-01  
**設計書**: [ADR 0004 (Rev.2)](../../docs/adr/0004-out-of-core-copc.md)（Claude Opus 5.5 `xhigh` 設計レビュー＋独立コードレビュー通過）  
**検証環境**: Windows 11 / 32 GB RAM / Rust `1.96.0` / Chrome WebGPU (NVIDIA Blackwell RTX 5060 Ti, `bc7-rgba-unorm`)

---

## 1. 実装ハイライト（1 億点・10 億点・100 億点対応）

- **バックエンド無制限 Out-of-Core COPC 1.0 ビルダー（`tools/optimizer` + `desktop-runtime`）**:
  - 5,000 万点上限および `u32::MAX`（42.9 億点）制約を撤廃し、`--memory-budget-mb`（既定 `2048` MiB、最小 `768` MiB）固定の 4 パス外部 Octree ビルダーを実装（純 Rust `#![forbid(unsafe_code)]`・新規外部クレートゼロ）。
  - Pass 1 到達数シミュレーション＋共通 `classify()`＋`+1` 段再帰スキュー分割により、インメモリ高速パスと **ノード完全一致・決定論的出力** を保証。
  - Windows `FILE_FLAG_DELETE_ON_CLOSE | FILE_ATTRIBUTE_TEMPORARY`（Unix は open 直後 unlink）の OS 自動回収スクラッチ、`PartialFile::create()` + `sync_data()`、および COPC 1.0 準拠 **絶対オフセット多階層 EPT Hierarchy EVLR** を実装。
  - `webviewer-opt inspect` / Rust `read_copc` / `decode_copc` も多階層 `-1` ページ追跡と 4 GiB 超ファイルの範囲読み込みに対応。
- **フロントエンド COPC Hierarchy 遅延展開 & LRU 折りたたみ（`packages/core`）**:
  - 起動時はルート Hierarchy ページのみ取得し、カメラが空間へ到達（および 1 段先読み）したタイミングで子ページをデコードワーカー経由でオンデマンド取得。
  - `LodNode.externalState` によるシャローコピー安全設計（`replaceLayerSource` ステージング／ロールバック完全両立）、構造的サブツリー閉包検証、メインスレッド `CopcHeader` 同一性維持（`colorShift` 色段差ゼロ）、25 万ノード到達時の **非表示サブツリー LRU 折りたたみ** を実装。

---

## 2. 実データ東京 1.13 億点ビルド＆変換ベンチマーク

- **対象データ**: 国土地理院 `dem1a_png`（1m レーザー DEM）+ `seamlessphoto`（z17・`44×44 = 1,936` タイル・都心 10.6 km × 10.6 km：皇居・丸の内・東京駅・新宿・渋谷・池袋・上野・品川）
- **有効点数**: **`113,393,175` 点（1.13 億点）**（欠損水域 6,028,009 画素を除外）
- **1,936 タイル取得＆4.08 GB LAS 1.4 ストリーミング生成**: **48.1 秒**（Node ピーク RSS `< 170 MiB`）
- **純 Rust `webviewer-opt copc` 変換実測**:
  - インメモリ高速パス: `4.08 GB` → `658.0 MB`（`4,516` ノード、最大深度 6）を **5.68 秒（約 2,000 万点/秒）**
  - Out-of-Core 多階層ページモード（`--memory-budget-mb 768`）: **ピーク RAM わずか `326.5 MiB`**・2 回連続変換で **バイト完全一致**
  - Out-of-Core 多階層ページモード（`--memory-budget-mb 1024 --hierarchy-page-limit 512`）: **36.8 秒**、`658.0 MB`、`4,516` ノード

---

## 3. Chrome WebGPU 実画面検証（多階層ページ 1.13 億点 + PLATEAU 2025 LOD2 315 棟）

| アングル | 初期オープン / パース | 同時描画点数 / 常駐ノード | PLATEAU 建物 / DC | CPU Encode | GPU Total | EDL Pass | VRAM | エラー |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1. 都心 10.6 km 広域俯瞰 | **200 ms** / **40.3 ms** | **1,936,924 点** / 143 | 315 / 93 | 4.99 ms | **0.99 ms** | 0.02 ms | **387.9 MB** | **0** |
| 2. 丸の内・東京駅近接 | — | **2,996,744 点** / 253 | 315 / 93 | 0.61 ms | **3.96 ms** | 0.10 ms | **387.9 MB** | **0** |
| 3. 皇居お堀ストリートレベル | — | **2,999,732 点** / 323 | 283 / 93 | **0.55 ms** | **4.33 ms** | 0.15 ms | **387.9 MB** | **0** |

**画質確認結果**: 3 アングルすべてでページ境界の欠けゼロ・`colorShift` 明暗段差ゼロ・インメモリ単一ページ版と **描画点数・常駐ノード数が完全一致** し、皇居お堀の土手・横断歩道・PLATEAU 建物基礎の接地まで劣化なく 1m 精細度で描画されることを確認。

![都心 10.6 km 広域俯瞰（1.13 億点多階層 COPC + PLATEAU）](./01-tokyo-113m-overview.png)

![丸の内・東京駅近接（299.6 万点同時描画 + 315 棟）](./02-tokyo-113m-marunouchi-closeup.png)

![皇居お堀・丸の内ストリートレベル（1m レーザー地形＆オルソ＋PLATEAU）](./03-tokyo-113m-moat-streetlevel.png)

---

## 4. 自動テスト結果
- `npm run typecheck` / `npm run build` / `npm run lint` (77 core files): **PASS**
- `npm test` (Vitest): **25 ファイル / 176 テスト PASS**（LRU 折りたたみ・再展開・ロールバック・Rust 多階層 COPC 相互読込含む）
- `tools/optimizer` Rust: **67/67 テスト PASS**・Clippy `-D warnings` 0 警告・ゴールデン 75 ファイル `drift: 0`
- `apps/desktop` Rust: **8/8 テスト PASS**・Clippy `-D warnings` 0 警告・`tauri check` PASS
- Chrome WebGPU `phase2c` スモーク: **196 フレーム 0 フリッカー・VRAM 差分 `0 B`**
