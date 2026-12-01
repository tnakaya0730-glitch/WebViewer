# ADR 0005 完了レポート — Out-of-Core 大規模 3DGS Streamed SOG ビルダー & モーメント整合 Gaussian Merge

- **設計ドキュメント**: [docs/adr/0005-out-of-core-3dgs-sog.md](../../docs/adr/0005-out-of-core-3dgs-sog.md) (Rev.2)
- **設計レビュー / 独立コードレビュー**: Claude Opus 5.5 (`xhigh`) — 設計レビュー全 14 件反映後、独立コードレビュー（1 Important + 10 Minor 指摘 → 全件修正）を経て **APPROVED**
- **実装**: Codex Sol (`gpt-6.2-sol high`) — 純 Rust (`#![forbid(unsafe_code)]`・追加クレート 0・C/C++ 依存 0)

---

## 1. 実装の要点

### 1.1 固定メモリ Out-of-Core 3DGS Streamed SOG パイプライン
従来のインメモリ 3DGS 変換上限を取り払い、`--memory-budget-mb`（SH0–2 最小 768 MiB / SH3 最小 1024 MiB、デスクトップ規定 2048 MiB）内で大規模 PLY を固定メモリ変換できる 3 パス Out-of-Core ビルダーを実装しました。

- **明示的 `SogMemoryPlan`** (`tools/optimizer/crates/optimizer-core/src/sog/memory.rs`):
  - SH 次数別フロア、`summary_budget`（最大 128 MiB）、`packer_budget`（最大 256 MiB）、`encode_slots`、`bucket_ram_cap` をアクティブ Rayon プール内で算出。
  - `min_node_splats <= max_file_splats` の事前検証と `leaf_capacity <= max_file_splats` クランプにより Pass 1 開始前に不整合をミリ秒で検出。
  - `leaf_capacity` はランタイムの 8 子ノード同時精緻化ヘッドルーム（`splatStreaming.ts`）を破壊しないよう安全上限内に保持し、ヘッダ由来および Pass 1 後の二重ノード数プリフライト（`MAX_LOD_NODES = 50,000`・最大深度 `<= 63`）を実施。
- **ロバスト空間バケット分割 & 偏りスピル** (`sog/ply.rs`, `sog/spill.rs`, `sog/stream.rs`):
  - 65k リザーバサンプルの 1%–99% 分位点による外れ値耐性バケット分割（最大 64 バケット・`ScratchDir` OS 自動回収・CRLF/境界検証済みストリーミング PLY リーダー）。
  - 偏り／同一点密集バケット時はバケット局所バウンド＋順序タイブレーク付き 2 分割ランク分割で深度爆発を防止。
  - Morton 深さ優先の即時兄弟マージ（必要時ディスクスピル）＋該当レベル優先パッカーフラッシュ＋`max_node_extent` 連動 M5 範囲ガード＋`rayon::scope` 有界並列エンコード（キャンセル時 `PartialDir` 再作成防止）。

### 1.2 結合則を満たすモーメント整合 Gaussian Merge（デフォルト `--coarsen merge`）
粗 LOD 生成を従来の単一スプラット間引き＋一律スケール拡大（`--coarsen subsample`）から、物理的な光学質量・3D 共分散を保存する **Associative Moment-Matching Gaussian Merge** に刷新しました（`sog/merge.rs`）。

- **2D 投影面積ベース重み & 光学質量**: $A_i = s_{\max,0}\cdot s_{\max,1}$、加法的質量 $(W_i, O_i) = (\alpha_i A_i, -\ln(1-\alpha_i)A_i)$ を下位から上位へそのまま引き継ぎ、階層間の結合則（Associativity）と平面タイル上の光学深度保存を両立。
- **全分散の法則 + 純 Rust 3×3 Jacobi 固有値分解 + Shepperd 四元数復元**: 複数ガウシアンの位置・回転・スケールを 3×3 共分散行列で厳密合成し、`project.wgsl` と同一の Hamilton 列ベクトル規約 `(w, x, y, z)` へ再構成。
- **Beer-Lambert 不透明度保存 & ヘイズ除去**: $\bar{\alpha} = \min(1 - e^{-O_{\text{sum}}/\bar{A}}, 1 - \prod(1-\alpha_i))$、`1/255` 下限なし、$m=1$ ビット厳密パススルー、空間外れ値に対する中央値コア保護、軸別 3σ 楕円体 AABB。

---

## 2. 1,000 万スプラット実データベンチマーク（Big Sur ドローン PLY）

- **入力**: `samples/bigsur-10m/bigsur_v2.ply`（10,000,000 実ドローン SH1 スプラット・1,040,000,634 B / 991.8 MiB・CC-BY-4.0）
- **実行コマンド**:
  `webviewer-opt sog bigsur_v2.ply -o <out> --mode streamed --coarsen <merge|subsample> --memory-budget-mb 1024 --force --json`

| 指標 | `--coarsen merge`（新デフォルト） | `--coarsen subsample`（旧方式） |
|---|---:|---:|
| 実行モード | `out-of-core` (SH1) | `out-of-core` (SH1) |
| 変換時間（コールド / ウォーム） | **21.87 s / 12.18 s** | 50.26 s |
| **ピーク RAM (PeakWorkingSet64)** | **366.8 MiB**（Private 341.4 MiB） | 390.8 MiB（Private 365.6 MiB） |
| 出力合計サイズ（全 7 LOD 込み） | **270.2 MB**（入力比 3.85× 圧縮） | 273.5 MB |
| チャンク数 / 総ファイル数 | **59 チャンク** / 473 ファイル | 59 チャンク / 473 ファイル |
| 生成ノード数 / 総 LOD スプラット数 | 718 ノード / 13,306,976 splats (LOD 0–6) | 718 ノード / 13,311,503 splats (LOD 0–6) |
| バイト単位の決定論性（再実行 SHA-256） | **473 / 473 ファイル完全一致（0 mismatch）** | — |

> 1,040 MB の入力 PLY に対し、`--memory-budget-mb 1024` 指定で **ピーク実メモリ 366.8 MiB**（予算の約 36%）に収まり、`merge` は旧 `subsample` より **小容量・省メモリ** で完了しました。

---

## 3. Chrome WebGPU 実画面比較（`merge` vs `subsample` & ライブ 1,000 万スプラット）

### 3.1 粗 LOD（LOD 6 ルート：65,093 splats = 元データの 0.65%・153 倍縮小）での直接比較
同一カメラ（`pos = [-8, 5, 8]`, `target = [0, 1.5, 1.5]`）から、1,000 万スプラットを **153 分の 1** に圧縮した最粗ルート（LOD 6）だけを描画した比較です。

| 新デフォルト：`--coarsen merge`（65,093 splats） | 旧方式：`--coarsen subsample`（65,308 splats） |
|---|---|
| ![Big Sur Coarse Merge](./bigsur-coarse-merge.png) | ![Big Sur Coarse Subsample](./bigsur-coarse-subsample.png) |
| 崖・岩場・ターコイズ色の波打ち際・緑の丘・崖上の赤い建物と道路のシルエットまで **0.65% のスプラット数でくっきり再現**（可視 58,900 splats・エラー 0） | 6 階層の反復スケール拡大（$2^6 = 64\times$ 肥大）により空・霧の外れ値スプラットが巨大な灰色の幕となって画面全体を覆い尽くし、地形が完全に視認不能 |

### 3.2 1,000 万スプラット Streamed SOG (`merge`) ライブ描画（既定 512 MB iGPU 予算）

| 俯瞰（同一カメラ・自動 LOD 精緻化後） | 崖・Highway 1 近接（LOD 0 精緻化） |
|---|---|
| ![Big Sur Streamed Overview](./bigsur-streamed-overview.png) | ![Big Sur Streamed LOD 0](./bigsur-streamed-lod0.png) |
| アクティブ **610,895 / 660,940 splats**・親子重複 **0**・VRAM **300.0 MB**・エラー **0** | アクティブ **463,680 / 646,757 splats**・崖上の白い駐車車両 2 台や岩肌・建物の窓まで鮮明に描画・VRAM **300.0 MB**・エラー **0** |

---

## 4. 検証ゲート結果

| チェック項目 | 結果 |
|---|---|
| `cargo test --workspace --manifest-path tools/optimizer/Cargo.toml --locked` | **89 passed**（SPDX 5 件・モーメント整合数学・Out-of-Core スピル/パッカー飽和・SH3 1024 MiB 境界・`inspect_header` 32 MiB・キャンセル保護含む） |
| `cargo clippy --workspace --all-targets ... -- -D warnings` & `rustfmt --check` | **PASS（警告 0）** |
| `npm run test:desktop` & `npm --workspace @webviewer/desktop run check` | **8 passed + Clippy/Check PASS** |
| `node packages/core/test/fixtures/generate-phase2b-fixtures.mjs --check` | **75 ファイル決定論的・`drift: 0`**（Streamed SOG 3 チャンク・138,389 B） |
| `npm run typecheck && npm run build && npm test && npm run lint` | **PASS（25 ファイル 191 Vitest PASS・強制スピル Merge TS デコード検証含む・Core 境界 77 ファイル PASS）** |
| `CORE_SMOKE_MODES=phase2b,phase2c node packages/core/test/browser/smoke.mjs` | **BOTH PASS（uncapturedErrors: 0）** |
