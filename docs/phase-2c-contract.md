# Phase 2C（Tauri v2 デスクトップ GUI + ローカル高速ストリーミング + 裏最適化自動差し替え `apps/desktop`）設計仕様 & 契約（Rev.2 — Claude 設計レビュー全件反映済）

> 本ドキュメントは **Phase 2C（`apps/desktop`：既存 `apps/web` ＋ `optimizer-core` 直接リンクの Tauri v2 デスクトップアプリ）** の確定設計契約です。
> Rev.1 に対する Claude Opus 5.5 (`xhigh`) 設計レビュー（Critical 5 / Important 9 / 12 項目チェックリスト）をすべて反映しています。
> 純 Web 版（`apps/web`）の 100% 独立動作・ビルド・テスト・Phase 0〜2B 回帰を一切壊さず、セキュリティ・原子差し替え・HTTP Range 並列ストリーミングを厳密保証します。

---

## 1. ディレクトリ構成 & Cargo 構成（I8, I9, N1, N2）

```text
apps/desktop/
  package.json                          # @webviewer/desktop（@tauri-apps/cli ^2.13.0）
  src-tauri/
    Cargo.toml                          # [workspace] 定義、dev opt-level=2、members=[".", "crates/desktop-runtime"]
    Cargo.lock                          # コミット固定
    deny.toml                           # Tauri 向け独自ライセンスポリシー（Windows SDK / tauri-utils MPL-2.0 を明示、pure-Rust tools/optimizer とは分離）
    tauri.conf.json                     # frontendDist: "../../web/dist", devUrl: "http://localhost:5173", COOP/COEP, CSP, webviewInstallMode
    capabilities/default.json           # 最小権限（core:default + 自前コマンド許可リストのみ。JS 側 dialog:allow-open 禁止！）
    icons/
      icon.png                          # 128x128 RGBA PNG
      icon.ico                          # Windows ビルド必須 ICO（PNG-in-ICO 128x128 + 32x32）
    crates/desktop-runtime/             # Tauri 非依存の純 Rust ランタイム（ヘッドレス cargo test 高速実行）
      Cargo.toml
      src/
        lib.rs                          # 公開モジュール
        server.rs                       # ループバック 127.0.0.1:0 並列 HTTP/1.1 Range 206 サーバ + 厳密 CORS/Host/パス防御
        jobs.rs                         # 1 アクティブ + キュー、専用 rayon プール (max(1, cores-2))、キャッシュ管理、LRU、キャンセル
    src/
      main.rs                           # Windows subsystem + lib::run()
      lib.rs                            # Tauri Builder・ネイティブ D&D ハンドラ・State・exit 時 graceful shutdown
      commands.rs                       # オペーク handle ベース IPC コマンド（JS へ生パスを一切受け付けない）
```

### `optimizer-core` 側の必須 3 改修（C2, C4, I8）
1. **ジョブ単位のユニークステージング（C2）**：`tools/optimizer/crates/optimizer-core/src/atomic.rs` の一時名 `<out>.partial-<pid>` / `<out>.old-<pid>` にプロセス内単調増加シーケンス `AtomicU64` を付加（`<out>.partial-<pid>-<seq>`）し、同一プロセス内の複数ジョブ衝突を根絶。
2. **ヘッダ専用高速インスペクト（C4）**：`optimizer-core::inspect_header(path)` を `optimizer-core` へ追加（巨大ファイルを丸読みせず、先頭数 KB のヘッダだけでフォーマット・点数/スプラット数・ファイルサイズ・プレビュー可否を即判定）。
3. **非フォーマットクレートのキャレット指定（I8）**：`tools/optimizer/crates/optimizer-core/Cargo.toml` の `serde` / `serde_json` / `thiserror` / `rayon` をキャレット（`^`）にして `tauri` v2 の依存グラフと衝突しないようにする（`Cargo.lock` のピンは維持）。

---

## 2. セキュリティ・ハンドルベース IPC & 正確なプレビュー閾値（C1, C4, C5, I1〜I7）

### 2.1 オペークハンドル設計（C1 — JS パス注入ゼロ）
- **JS からファイルパス（`inputPath` / `outputPath` / `force`）を一切受け付けない**。
- ネイティブファイル選択ダイアログ（Rust 側 `tauri-plugin-dialog`）および Tauri ネイティブ D&D イベント（`dragDropEnabled: true` の Rust 側ハンドラ）は、選択されたパスを Rust 側の `SourceRegistry` に登録し、**オペーク `sourceId`（および必要なら `mountId`）** だけをフロントエンドへ返す。
- 最適化出力先は **常に `app_cache_dir/optimized/<sha256(canonical_path, size, mtime, schema_ver)>/v<seq>/`**（バージョン付ディレクトリ）へ格納する（ユーザー元フォルダの読み取り専用／OneDrive 汚染や Windows ロック競合を完全回避）。起動時に古い `.partial-*` を掃除し、キャッシュ総量に LRU 上限（既定 4 GiB）を設ける。
- `capabilities/default.json` には自前コマンド許可のみを記載し、`dialog:allow-open` 等を JS へ公開しない。

### 2.2 正確なプレビュー閾値（C5 — コア上限と完全一致）
- **最適化済（即ストリーミング）**：`.copc.laz` / `.sog` / `lod-meta.json` / `meta.json` / `tileset.json`（`canPreviewDirectly = true, needsOptimization = false`）。
- **GLB**：`sizeBytes <= 128 * 1024 * 1024`（`renderEngine.ts` 128 MiB 上限と一致）なら `canPreviewDirectly = true`、大規模（`> 32 MiB`）または上限超過時は `needsOptimization = true`。
- **PLY**：`inspect_header` で読んだ `vertex_count <= 3_000_000` かつ `sizeBytes <= 500 * 1024 * 1024` なら `canPreviewDirectly = true`、`vertex_count > 500_000` または超過時は `needsOptimization = true`（300 MB 固定閾値は廃止）。
- **非 COPC `.las`/`.laz`**：常に `canPreviewDirectly = false, needsOptimization = true`（即バックグラウンド COPC 最適化）。

### 2.3 ローカル HTTP/1.1 Range 206 サーバ契約（I1, I2, I3）
- **バインド**：`127.0.0.1:0`（エフェメラルポート）＋セッション固定 128 bit 乱数トークン `/m/<token>/<mountId>/<percent-encoded-relPath>`。
- **CORS / Host / PNA（I1）**：
  - `Origin` は明示許可リスト（本番 `http://tauri.localhost`、`useHttpsScheme: false` 固定；開発 `http://localhost:5173` / `http://127.0.0.1:5173`）のみをエコーし `Vary: Origin` を付与（`Access-Control-Allow-Origin: *` 禁止）。
  - `Host` ヘッダが `127.0.0.1:<port>` 以外なら `403`（DNS リバインディング防御）。
  - `OPTIONS` プリフライトに対し `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`、`Access-Control-Allow-Headers: Range`、`Access-Control-Allow-Private-Network: true`、`Access-Control-Max-Age: 600` を返却。
  - `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`。CORS が `COEP: require-corp` を満たすため `CORP: cross-origin` は付与しない。
- **並列 Range & Graceful Shutdown（I2）**：
  - 上限付スレッドプール／スレッド・パー・コネクション（最大 32 並列接続・読み書きタイムアウト 10 s）で 6 並列 keep-alive Range 要求を一切ブロックせずに `io::copy` ストリーミング配信。
  - 単一レンジのみサポートし Range 要求には常に `206 Partial Content`（範囲外は `416` + `Content-Range: bytes */<size>`）、`HEAD` 対応、MIME テーブル（`.json`, `.glb`, `.webp`, `.png`, `.jpg`, `.ktx2`, `.sog`, `.laz`）。
  - アプリ終了時は全ジョブをキャンセル → サーバ停止フラグ＋ダミー接続で `accept()` 解除 → ワーカー join。
- **Windows パス防御 & 参照カウント（I3）**：
  - 相対パス内の `.` / `..` / `\` / `:`（ドライブ・NTFS ADS）/ 制御文字 / Windows 予約デバイス名（`CON/PRN/AUX/NUL/COM1..9/LPT1..9`）/ 末尾ドット・空白を即 `403` 拒否。
  - 結合後に `std::fs::canonicalize` し、正規化ルート（`\\?\` verbatim 接頭辞込み）とコンポーネント単位で前方一致を検証。
  - 単一ファイルマウントはその 1 ファイルのみ配信。マニフェスト（`tileset.json` / `lod-meta.json` / `meta.json`）マウント時は親ディレクトリ配下の相対アセットを配信（ディレクトリ一覧は禁止）。マウントは参照カウント管理し、旧プレビューマウントは差し替え完了後に `release_mount(mountId)` で解放。

### 2.4 Tauri 設定 & CSP（I4）
- `tauri.conf.json`：
  - `app.security.headers` に `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp` を設定。
  - `app.security.csp` に `script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:*; img-src 'self' blob: data: http://127.0.0.1:*`。
  - `additionalBrowserArgs` は使わない（Tauri 既定引数を上書きするため）。`useHttpsScheme: false` 明示。`bundle.windows.webviewInstallMode: { type: "downloadBootstrapper" }`。起動時に `crossOriginIsolated` と `navigator.gpu` を診断ログ記録。

---

## 3. `@webviewer/core` 原子差し替えコマンド `replaceLayerSource`（C3）

```ts
// packages/core/src/api/types.ts — ViewerCommand へ追加
| {
    type: 'replaceLayerSource';
    commandId?: string;
    id: string;
    source: AddLayerSource;
    name?: string;
  }
```
- **契約（C3）**：
  - 対象レイヤー `id` の **`id`・`visible`・`pickable`・`opacity`・`transform`（既存の `pivot` 含む！）・紐づく `annotations` / `measurements`** を一切変更・切断せず保持する。
  - 新ソースの読み込み完了まで **旧コンテンツの描画をそのまま維持（フリッカーゼロ）**。
  - 新ソースが準備完了した瞬間に単一フレームで旧データセットを新データセットへ差し替え、`cameraFocus` は**絶対に行わない**（ユーザーの閲覧視点を維持）。
  - 新ソースのロード失敗時は旧コンテンツを維持したままエラーイベントを通知する。
  - `reducer.ts`：対象 `id` が存在しない場合は `not_found`、有効なら `status` を保ちつつソース差し替えを受理。

---

## 4. IPC 契約 & フロントエンド接続（C4, I5, I6, I7, N4）

- **Tauri IPC コマンド（`apps/desktop/src-tauri/src/commands.rs`）**：
  - `desktop_pick_file() -> Option<DesktopAssetHandle>`（ネイティブファイル選択）
  - `desktop_start_optimize(sourceId, mode?, replaceLayerId?, onProgress: Channel<DesktopOptimizeProgress>) -> DesktopJobStarted`（`optimizer-core` の実際の `OptimizeProgress` JSON + `jobId` をそのまま転送）
  - `desktop_cancel_optimize(jobId)`
  - `desktop_release_mount(mountId)`
  - Tauri イベント：`desktop:file-dropped`（ネイティブ D&D → `DesktopAssetHandle`）、`desktop:optimize-complete`（`{ jobId, replaceLayerId?, ok, cancelled?, error?, mount?, report? }` — `report` は `optimizer-core::OptimizeReport` の実際の JSON そのまま！）。
- **フロントエンド（`apps/web/src/desktopBridge.ts` & `LayersPanel.tsx`）**：
  - `@tauri-apps/api/core` (`isTauri`, `invoke`, `Channel`) および `@tauri-apps/api/event` (`listen`) を `isTauri()` 判定後の動的 `import()` で利用（純 Web 環境では一切ロードされず 0 オーバーヘッド）。
  - **レース対策（I7）**：1 レイヤー 1 ジョブ制約、プレビューレイヤーがジョブ中に削除された場合は自動キャンセル＆再追加しない、差し替え時は最新スナップショットを参照し古い完了イベントを破棄、差し替え成功後に旧プレビューの `desktop_release_mount(oldMountId)` を呼ぶ。
  - **トークン秘匿（N4）**：UI の通知バナー・レイヤー表示にはフレンドリー名（`name`）のみを表示し、`http://127.0.0.1:<port>/m/<token>/...` URL は表示しない。

---

## 5. テスト・検証計画 & 並列担当境界（N1, N2）

- **並列担当境界（厳格分離・23:40 以降 Codex 復帰）**：
  - **Codex Sol（`gpt-6.2-sol`, `--effort high`）— `tools/optimizer/**` + `packages/core/**` + `apps/desktop/**`**：
    1. `tools/optimizer`: `atomic.rs` ユニーク連番ステージング、`inspect_header` の `optimizer-core` 化、非フォーマットクレートのキャレット指定（`cargo test` + `clippy` 維持）。
    2. `packages/core`: `replaceLayerSource` コマンド（`types.ts`, `reducer.ts`, `layerManager.ts`, `renderEngine.ts`）＋ Vitest テスト（ピン・計測・pivot・transform・opacity 保持＆失敗時ロールバック検証）＋ `phase2c.mjs` ブラウザテスト。
    3. `apps/desktop`: `crates/desktop-runtime`（`server.rs` 並列 Range 206 / CORS / Host / Windows パス防御 / 参照カウント / shutdown + `jobs.rs` 専用 rayon プール・1 アクティブ+キュー・キャッシュ LRU・キャンセル）＋ `src-tauri`（Tauri v2 設定・CSP・COOP/COEP・最小 capability・ハンドルベース IPC コマンド・ネイティブ D&D・`deny.toml`）＋全 Rust 単体/結合テスト＆`cargo clippy -D warnings`＆`cargo check`。
  - **Codex Luna（`gpt-6-luna`）— `apps/web/**`**：
    1. `apps/web/src/desktopBridge.ts`（`isTauri()` 動的 `@tauri-apps/api` ラッパー・純粋なジョブ状態機械・差し替えレース管理・トークン URL 秘匿ヘルパ）。
    2. `apps/web/src/components/LayersPanel.tsx` & `apps/web/src/App.tsx`：`Open Local File (Desktop)` ボタン、`Optimize in Background` アクション、進捗バー＋キャンセルボタン、`replaceLayerSource` による原子差し替え、削除時自動キャンセル、純 Web 環境での完全透過動作（厳格 UTF-8・ASCII-only）。
- **検証ゲート**：
  - `npm run test:desktop`（`cargo test --workspace` + `cargo clippy --all-targets -- -D warnings`）
  - `npm --workspace @webviewer/desktop run check`（`tauri` バイナリコンパイル＋`tauri-build` アイコン/スキーマ検証）
  - `npm run typecheck && npm run build && npm test && npm run lint`（`@tauri-apps` が `packages/core/src/` に混入していないことも AST 検査）
  - `npm run test:optimizer`（Phase 2B 回帰ゼロ）＋ `CORE_SMOKE_MODES=phase2c`（`replaceLayerSource` 実 WebGPU 原子差し替え・ピン/ピボット維持実証）
