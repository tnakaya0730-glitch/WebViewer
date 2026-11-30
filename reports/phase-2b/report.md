# Phase 2B 完了レポート — Rust 最適化パイプライン（`tools/optimizer`）

- **対象ブランチ**: `feat/phase-2b-rust-optimizer` → `main`
- **設計契約**: [`docs/phase-2b-contract.md`](../../docs/phase-2b-contract.md)（Rev.2 + レビュー改訂済）
- **Rust ワークスペース**: [`tools/optimizer/Cargo.toml`](../../tools/optimizer/Cargo.toml)（Edition 2024 / Resolver 3 / `rust-version = "1.96"`・`Cargo.lock` 固定・`deny.toml` 検証済）
- **計測環境**: Windows 11 / `rustc 1.96.0` / Chrome Headless WebGPU / NVIDIA Blackwell (RTX 5060 Ti, `?limits=default`)

---

## 1. 実装サマリ（純 Rust ライブラリ `optimizer-core` ＋ `webviewer-opt` CLI）

1. **純 Rust・ゼロ C/C++ ビルド依存・許容ライセンス厳守**
   - `optimizer-core`（`Send + Sync`、Phase 2C Tauri デスクトップ GUI から直接リンク可能）＋ `optimizer-cli`（`webviewer-opt`：`copc | sog | tiles | inspect | auto`）。
   - `cargo tree` 全 **35 サードパーティクレート** が `MIT / Apache-2.0 / BSD-3-Clause / ISC / Zlib / Unicode-3.0 / Unlicense` のみ、`cc` / `cmake` / `*-sys` 依存 **ゼロ**（`clap` の `color` 無効化で `windows-sys` も排除、CI テスト `dependency_policy.rs` が `cargo metadata --locked` の SPDX を自動検証）。
   - 原子書込（`<out>.old-<pid>` 退避 → `.partial-<pid>` スワップ → 削除、失敗時ロールバック＆ステージ保護）・`Arc<AtomicBool>` キャンセル（Ctrl-C 2 回目即終了 130・長ループ内検査）・camelCase NDJSON 進捗（`schemaVersion: 1`, `<= 10 Hz`）・ビット同一決定論。
2. **Pipeline A：LAS/LAZ → COPC 1.0 (`.copc.laz`)**
   - LAS 1.2–1.4 / LAZ（PDRF 0–3 → 6/7 正規化・データセット全体 RGB `×257`・PDRF 6/7/8 + Extra Bytes）から ADD Octree（深度上限 31・ノード ≤ 256 MiB）を構築し、**LAZ v3 layered 明示**（`Point14/RGB14/RGBNIR14/Byte14` version 3、`compressor = 3`, `chunk_size = u32::MAX`）で並列圧縮。
   - 厳密 375 B LAS 1.4 ヘッダ＋先頭 COPC Info VLR（160 B）＋32 B Hierarchy EVLR を出力。**150 万 / 100 万 / 80 万点 PDRF 6/7/8 出力の全チャンクが Node `laz-perf@0.0.7` でバイト完全一致**を実証。
3. **Pipeline B：3DGS `.ply` → PlayCanvas SOG v2 (`.sog`) & Streamed SOG (`lod-meta.json`)**
   - 非軸反転・非有限ドロップ・`means` log 16bit・`scales` log 領域シード固定 k-means・`quats` v2 smallest-three (`wxyz`, `A = 252 + idx`)・`sh0` 生 `f_dc`＋sigmoid・`shN`（bands 1–3, 64×coeffs, 16bit labels）。
   - `image-webp = 0.2.4` で VP8L ビット厳密ロスレス（`A=0` 非ゼロ RGB & `A=252..255` 往復検証）＋約 80 行の自前 Store-only ZIP（`crc32fast`・固定 DOS 時刻）。
   - `--mode streamed` で `lod-meta.json` v1（`hierarchical: true`・非バンドル `meta.json`・空ノード禁止・部分木葉数基準の粗 LOD スケール補正・既定 `262,144` スプラット/ファイルで 64 MiB キャッシュ収容）。**40 万スプラット SH3 SOG を 1.8 秒で変換**。
4. **Pipeline C：GLB → 3D Tiles 1.1 (`tileset.json` + 外部 `sub_*.json` + バッチ RTC GLB)**
   - Y-up GLB 維持＋Z-up `boundingVolume.box`＋GLB ルートノード `f64` RTC 変換（`tile.transform` なし、`CESIUM_RTC` なし）。
   - 純 Rust 頂点クラスタリング簡略化 `(cell, material, featureId)` による `refine: "REPLACE"` 親 LOD、`_FEATURE_ID_0`（`UNSIGNED_SHORT` / `FLOAT`、glTF 準拠、`nullFeatureId` 保存・非衝突合成 ID 名前空間）、**共有テクスチャを `textures/<n>.<ext>` へ 1 度だけ出力し全 33 タイルから相対 `image.uri` 参照**。**72 万三角形 GLB を 0.3 秒でタイル化**。

---

## 2. 実画面スクリーンショット（Rust `webviewer-opt` 出力 → 本番 `vite preview` Chrome WebGPU）

### (1) Rust 生成 3 種アセット同時描画（COPC 1.0 + Streamed SOG SH3 + 入れ子 3D Tiles 1.1）
![Rust All 3 Modalities Simultaneous](./01-rust-all3-simultaneous.png)
- `cloud.copc.laz`（4,340 点表示・`LAZ: ready 9.6 ms`）＋ `streamed-sog/lod-meta.json`（1,000 スプラット SH3・`SOG: ready 23.4 ms`）＋ `tiles/tileset.json`（外部 `sub_4.json` / `sub_20.json` 展開、`GPU total: 0.04 ms`, `errors: 0`）。

### (2) Rust 3D Tiles 1.1 クローズアップ（共有 `textures/0.png` 332 B を全 33 タイルで共有）
![Rust 3D Tiles Shared Texture](./02-rust-3dtiles-shared-tex.png)
- 33 枚の重複埋込 PNG を 1 枚の共有 `tiles/textures/0.png` へ統合しつつ、テクスチャ貼付建物＆`_FEATURE_ID_0` ピッキング（`110 / 102 / 103`）を 0 エラーで実証。

---

## 3. Claude Opus 5.5 (`xhigh`) 設計レビュー & コードレビュー結果

- **設計レビュー（Rev.1 → Rev.2）**：Critical 7 / Important 9（COPC バイト配置・LAZ v3 明示＆`laz-perf` スパイク・SOG 非軸反転・Streamed SOG 非バンドル＆空ノード禁止・3D Tiles Y-up GLB＋Z-up box・純 Rust 簡略化・Store ZIP）を全件反映。
- **独立コードレビュー（実装後）**：Critical 2 / Important 7 / Nice-to-have 8 を検出し、全 Critical・Important＋主要 N 項目を修正完了：
  - **C1**：`atomic.rs` の `--force` を `<out>.old-<pid>` 退避→スワップ→削除（失敗時ロールバック＆`.partial-<pid>` 保護）へ安全化（5 件のロールバックテスト追加）。
  - **C2**：3D Tiles 共有テクスチャの重複埋込を `textures/<n>.<ext>` 相対 URI 共有へ変更（33 コピー → 1 ファイル 332 B）。
  - **I1〜I7**：`max_file_splats` 既定 `262,144`、部分木葉数基準の粗 LOD ブースト、`_FEATURE_ID_0` `UNSIGNED_INT` 禁止、`generate-phase2b-fixtures.mjs --check` ゴールデン差分検知、`cargo clippy -D warnings`＋`cargo metadata --locked` 実 SPDX ライセンス強制、Ctrl-C 2 回目即終了＆長ループキャンセル、`nullFeatureId`＆非衝突合成 ID。

---

## 4. 検証結果サマリ

| チェック項目 | 結果 |
|---|---|
| `npm run test:optimizer`（一気通貫 E2E） | **PASS**（Rust 全テスト・`cargo clippy -D warnings`・`--release`・`--check` 差分 0・Vitest・Chrome WebGPU `phase2b` 全通過） |
| `cargo test --workspace` (`WEBVIEWER_REQUIRE_NODE=1`) | **PASS**（`laz-perf@0.0.7` バイト完全一致・VP8L `A=0 / A=252..255`・ロールバック・ライセンス SPDX 検証含む） |
| `cargo clippy --workspace --all-targets -- -D warnings` | **PASS**（0 warnings） |
| `npm run typecheck` / `npm run build` | **PASS**（0 errors / `1.29 s`） |
| `npm test` (Vitest・`cargo` 非混入) | **PASS**（23 ファイル / **150/150 tests**） |
| `npm run lint` (AST コア境界) | **PASS**（76 ファイル） |
| `CORE_SMOKE_MODES=phase2b` Chrome WebGPU | **PASS**（COPC 5,000 点ピック誤差 1.5 mm・SOG SH3・Streamed SOG 切替 `966→142→966` 重複 0・入れ子 3D Tiles 展開 2・共有テクスチャ 1 ファイル・ピック ID `110/102/103`・3 種同時描画・エラー 0） |

詳細 JSON: [`capture-summary.json`](./capture-summary.json)
