# Phase 2C 完了レポート — Tauri v2 デスクトップ GUI・原子的ソース差し替え・実データ東京ツイン（PLATEAU + 地理院 1m メッシュ）

**日付**: 2026-12-01  
**ブランチ**: `feat/phase-2c-tauri-desktop` → `main`  
**検証環境**: Windows 11 / Node `v24.22.2` / Rust `1.96.0` / Chrome WebGPU (NVIDIA Blackwell RTX 5060 Ti, `bc7-rgba-unorm`, `timestamp-query`, `subgroups`)  
**設計・レビュー**: Claude Opus 5.5 (`xhigh`) による事前設計レビュー（Contract Rev.2）および実装後の独立コードレビュー（Critical 1 件・Important 9 件 + `CESIUM_RTC` 指針 7 点を全件修正）  
**実装分担**: Codex Sol (`gpt-6.2-sol high`: `packages/core`, `apps/desktop`, `tools/optimizer`, `scripts`) × Codex Luna (`gpt-6-luna`: `apps/web`) の完全ファイル分離並列実装

---

## 1. 実装成果物サマリー

### A. Tauri v2 デスクトップアプリ（`apps/desktop`）
- **ヘッドレスランタイム (`apps/desktop/src-tauri/crates/desktop-runtime`)**:
  - `server.rs`: ループバック専用 (`127.0.0.1:0`) の並列 Keep-Alive + HTTP Range `206` ローカルアセットサーバ。128-bit ランダムトークン付き URL、厳格な `Host` / `Origin` 許可リスト（リリースビルドでは dev オリジン無効化）、`Vary: Origin` / `Access-Control-Allow-Private-Network`、`nosniff` / `no-store`、RFC 9110 準拠の不正 `Range` 無視 (`200 OK`)・範囲外 `416`、同時接続上限超過時の `503 Service Unavailable`、Windows パストラバーサル（`.`, `..`, `\`, `:`, 制御文字, 予約デバイス名, 末尾 `.`/空白）・ドットファイル・未登録拡張子防御、`canonicalize` + コンポーネント単位 `starts_with`、レスポンス送信完了まで保持される参照カウント付きマウントリース、`accept()` 一時エラー（`WSAECONNRESET` / `EMFILE`）での耐障害性、およびロック外トゥームストーン削除を実装。
  - `jobs.rs`: `optimizer-core` に直接リンクする非同期最適化ジョブマネージャ。不透明 `sourceId`（生ファイルパスを WebView に一切露出しない `SourceRegistry`）、専用 Rayon スレッドプール (`max(1, cores-2)`)、単一アクティブ実行＋キュー・レイヤー単位排他、バージョン付きキャッシュキーと 4 GiB LRU 自動退避（マウント中のキャッシュは保護）、即時キャンセル、IPC レポートからの生パス除去、非 Gaussian PLY の安全な拒否、起動時スイープのワーカースレッド化を実装。
- **Tauri v2 シェル (`apps/desktop/src-tauri`)**:
  - `lib.rs` / `commands.rs`: ネイティブファイルピッカー（`spawn_blocking`）、Rust 側ファイルドラッグ＆ドロップ登録とサニタイズ済み失敗通知 (`desktop:file-drop-error`)、ページリロード時のセッションマウント解放 (`PageLoadEvent::Started`)、`desktop_start_optimize` / `desktop_cancel_optimize` / `desktop_release_mount` IPC コマンド。
  - `tauri.conf.json` / `capabilities/default.json` / `deny.toml`: COOP/COEP (`same-origin` / `require-corp`)、`useHttpsScheme: false`、`data: blob:` を許可した CSP、最小権限 Capability（`dialog:allow-open` なし）、専用ライセンスポリシー (`deny.toml`)、コミット済みアイコン群。

### B. コアエンジン原子的ソース差し替え & `CESIUM_RTC` ネイティブ対応（`packages/core`）
- **`replaceLayerSource` 原子的差し替え**:
  - レイヤーの `id`, `visible`, `pickable`, `opacity`, `transform`, 元の `pivot`、および紐付く空間ピン・2 点間計測をすべて保持したまま、裏側で対象レイヤーのみをステージング・準備完了後に 0 フリッカーで切り替える原子的コマンドを実装（カメラ再フォーカスなし・読み込み失敗時は旧ソースを無傷で維持）。
  - ステージング対象を対象レイヤーのみに限定（他レイヤーの再ストリーミングや VRAM 2 倍化を排除）し、切替後およびロールバック後に GPU メモリ割り当てがベースラインと **0 バイト差分** で一致することを Chrome WebGPU 自動テスト (`phase2c.mjs`) で検証。
  - ステージング 30 秒タイムアウトを壁時計から描画フレーム累積時間（ウィンドウ非表示時は一時停止）に変更し、バックグラウンド最適化完了時の自動差し替え失敗を防止。
  - `SplatPipeline` / `Renderer` 破棄時にソートワーカーへクリアメッセージを送り、CPU ソート側の旧データ滞留（最大 ~100 MB）を解消。
  - `scripts/check-core-boundaries.mjs` を拡張し、`packages/core/src/**` からの `@tauri-apps` 参照を静的に禁止。
- **公式 PLATEAU 対応 `CESIUM_RTC` ネイティブ実装 (`packages/core/src/mesh/glbLoader.ts`, `tilesetLoader.ts`)**:
  - 国土交通省 Project PLATEAU の公式 3D Tiles 配信（`b3dm`）が `extensionsRequired` に要求する `CESIUM_RTC` をネイティブ対応。
  - glTF JSON チャンクを先にパースし、`extensions.CESIUM_RTC.center`（有限 3 要素検証付き）を `Float64` の `world` 行列内で `tile.transform * T(b3dm RTC_CENTER) * T(CESIUM_RTC.center) * upAxisTransform` として合成（ECEF ~6.4×10⁶ m 座標系での浮動小数点ジッターを完全防止）。
  - 3D Tiles 1.0 の `asset.gltfUpAxis` (`"Z"` / `"Y"`) にも対応し、単体 GLB では `CESIUM_RTC` による 6,000 km 逸脱を警告付きで回避。

### C. Web UI デスクトップ統合ブリッジ（`apps/web`）
- `apps/web/src/desktopBridge.ts`: `globalThis.isTauri` / `__TAURI_INTERNALS__` の事前判定により、**通常ブラウザ起動時には `@tauri-apps/api` チャンクを 1 バイトもフェッチしない** 遅延ロード設計。
- 権威ある `commandResult` 待機（タイムアウトによる早期マウント解放バグ C1 を根絶）、スナップショット差分による孤立マウント全解放（I1）、`jobId` 確定前完了イベントのバッファリング（I2）、クライアント生成レイヤー ID による確実な `addLayer` 追跡（I9）、共有 `redactLocalUrls()` によるトークン付き URL の完全マスク（`layer.error` 含む・I7）、進捗のイミュータブル更新と `useCallback` 最適化（M13）。

### D. 実データ東京デジタルツイン取得スクリプト（`scripts/fetch-gsi-plateau.mjs`）
- 国土地理院タイル（標高 DEM5A/5B/10B + シームレス空中写真 z17）から 1m メッシュ点群を生成し `webviewer-opt copc` で 2,434,981 点の COPC 1.0 を自動構築、さらに公式 MLIT PLATEAU 2025 千代田区 LOD2（東京駅・丸の内・大手町 40 タイル / 315 棟）と同一座標系（建物基礎との標高差中央値 `-0.15 m`）で重ね合わせ可能なローカル配信サーバ (`--serve`, `127.0.0.1` 限定) を整備。

---

## 2. 検証結果サマリー

| 検証項目 | コマンド / 内容 | 結果 |
|---|---|---|
| TypeScript 型チェック | `npm run typecheck` (`@webviewer/core` + Worker host + `@webviewer/web`) | **PASS (0 errors)** |
| 本番ビルド | `npm run build` (`vite build`, 1.38 s) | **PASS**（通常ブラウザ起動時の Tauri チャンク取得数 = **0**） |
| コア単体テスト | `npm test` (Vitest) | **PASS (24 files / 159 tests, 1.43 s)** — `CESIUM_RTC`・`replaceLayerSource` テスト含む |
| 境界静的検査 | `npm run lint` (`check-core-boundaries.mjs`) | **PASS (77 files, React/DOM/`@tauri-apps` 0 件)** |
| デスクトップ Rust テスト＆Clippy | `npm run test:desktop` (`cargo test` + `clippy --all-targets -D warnings`) | **PASS (7/7 tests, 0 warnings)** |
| Tauri クレート検査 | `npm --workspace @webviewer/desktop run check` | **PASS (1.09 s)** |
| オプティマイザ回帰＆ゴールデン検証 | `cargo test --locked` + `clippy` + `generate-phase2b-fixtures.mjs --check` | **PASS (62/62 tests, 75 files, `drift: 0`)** |
| Chrome WebGPU `phase2c` スモーク | `CORE_SMOKE_MODES=phase2c node packages/core/test/browser/smoke.mjs` | **PASS (`sampledFrames: 199`, `minGeometryPixels: 314`, `uncapturedErrors: 0`)** |

### Chrome WebGPU `phase2c` VRAM リークゼロ実測
- ベースライン割り当て: **`140,628,748 B`**
- 原子的カットオーバー後: **`140,628,748 B`**（差分 **0 B**）
- 失敗ロールバック後: **`140,628,748 B`**（差分 **0 B**）
- インプレース差し替え前後: **`171,960,432 B` → `171,960,432 B`**（差分 **0 B**）

---

## 3. 実画面スクリーンショット・実測テレメトリ

### 3.1 実データ東京デジタルツイン（PLATEAU 2025 千代田区 LOD2 + 地理院 1m メッシュ 243 万点 COPC）

40 タイル / 315 棟のテクスチャ付き PLATEAU 2025 LOD2 建物モデルと、2,434,981 点の国土地理院 z17 1m メッシュ点群（COPC 1.0）を同時ストリーミング描画。

| 視点 | 描画点数 / 総点数 | 常駐タイル / 描画パーツ / Draw Calls | CPU Encode | GPU Total | EDL Pass | VRAM | エラー |
|---|---:|---:|---:|---:|---:|---:|---:|
| 遠景 (`01`) | 80,324 / 2,434,981 | 40 / 315 / 93 | 0.78 ms | **3.11 ms** | 0.18 ms | 387.9 MB | 0 |
| 丸の内・東京駅俯瞰 (`02`) | **974,393** / 2,434,981 | 40 / 315 / 93 | 0.56 ms | **2.62 ms** | 0.09 ms | 387.9 MB | 0 |

![東京駅・丸の内 PLATEAU 2025 LOD2 + 地理院 1m メッシュ 243万点（俯瞰）](./02-tokyo-plateau-gsi-closeup.png)

![東京駅・丸の内 PLATEAU 2025 LOD2 + 地理院 1m メッシュ（遠景シルエット）](./01-tokyo-plateau-gsi-overview.png)

### 3.2 公式 MLIT Project PLATEAU 2025 CDN 直接ストリーミング（ネイティブ `CESIUM_RTC`）

無加工の公式 PLATEAU 配信 URL（`https://assets.cms.plateau.reearth.io/.../13101_chiyoda-ku_lod2/tileset.json`）をブラウザから直接読み込み、ネイティブ `CESIUM_RTC` デコードで **93 タイル / 778 パーツ / 156 Draw Calls** を **GPU Total 0.95 ms**・エラー 0 件で描画。

![公式 MLIT PLATEAU 2025 千代田区 LOD2 直接読込（CESIUM_RTC）](./03-plateau-official-cesium-rtc.png)

### 3.3 `replaceLayerSource` 原子的ソース差し替え（SOG → Streamed SOG + 3D Tiles 同時描画）

`Rust 3D Tiles 1.1` と同時に表示中の `Preview SOG` レイヤーに対し、`opacity: 0.92`・`translation: [0.5, 0.2, 0]` を設定した状態で `replaceLayerSource` を実行。`id` / `opacity` / `translation` を完全保持したまま `Optimized Streamed SOG`（1,284 splats）へ無停止切替（`swapOk: true`, `GPU Total: 0.18 ms`, `uncapturedErrors: 0`）。

![Phase 2C replaceLayerSource 原子的ソース差し替え](./04-phase2c-replace-swap.png)

---

## 4. 独立コードレビュー対応記録（Claude Opus 5.5 `xhigh`）

- **Critical 1 件（全件解消）**:
  - `C1`: UI 側 15 秒タイムアウトによるステージング中の早期マウント解放を撤去し、コアの権威ある `commandResult` のみで解放判定するよう修正。
- **Important 9 件（全件解消）**:
  - `I1`: スナップショット差分による全レイヤーマウントの自動解放。
  - `I2`: `desktop:optimize-complete` 先着時の完了イベントバッファリング。
  - `I3`: ステージングタイムアウトを描画フレーム累積時間へ変更。
  - `I4`: 対象レイヤー限定ステージングによる VRAM 倍増解消＋0 バイト差分検証追加。
  - `I5`: ソートワーカー破棄時の CPU バッファ解放メッセージ追加。
  - `I6`: `accept()` 一時エラー時のループ継続＆バックオフ。
  - `I7`: 共有 `redactLocalUrls()` の `layer.error` および全 UI テキストへの適用。
  - `I8`: キャンセル・失敗時のハンドル削除を `pending:` キー限定へ修正。
  - `I9`: クライアント生成 ID による `addLayer` 追跡と失敗時マウント即時解放。
- **Minor & `CESIUM_RTC` 指針**: `M1`–`M8`, `M10`–`M16`, `M20`–`M21`, `R1`–`R7` を反映済み。
