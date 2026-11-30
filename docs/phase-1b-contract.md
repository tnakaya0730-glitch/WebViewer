# Phase 1B（実データローダ強化）設計仕様 & インターフェース契約（Rev.2 — Claude 設計レビュー全件反映済）

> 本ドキュメントは **Phase 1B（実データローダ強化：COPC 実 LAZ デコード・PlayCanvas SOG v2 / Streamed SOG 単一 LOD 選択・glTF Draco / Meshopt 圧縮・入れ子 3D Tiles・ベースカラーテクスチャ）** の確定設計および `@webviewer/core` ↔ `apps/web` 契約です。
> Rev.1 に対する Claude Opus 5.5 (`xhigh`) 設計レビュー（Critical 7 / Important 12 / 17 項目チェックリスト）をすべて反映しています。
> すべての新規外部依存は **MIT / Apache-2.0 の許容ライセンス** に限定し、WebGPU 既定 limits（`?limits=default`）・COOP/COEP・Worker デコード・Phase 0-C GPU/VRAM 回帰ゲートを維持します。

---

## 1. Phase 1B のスコープとライセンス・依存関係（C1, C3, C7, I10）

### 採用外部ライブラリ / ベンダー資産（すべて MIT / Apache-2.0）
| 機能 | 入手元 / バージョン（厳密固定） | ライセンス（実物確認済） | 配置 / ロード方式 |
|---|---|---|---|
| COPC LAZ デコード | `laz-perf@0.0.7` (`packages/core` `dependencies`) | **Apache-2.0** (`hobuinc/laz-perf` `COPYING` 確認済) | `decode.worker` 内：`laz-perf/lib/worker/laz-perf.wasm?url` → `fetch` → `wasmBinary` 注入（Node/Vitest は `lib/node/laz-perf.wasm` 注入） |
| glTF Meshopt 復号 | `meshoptimizer@1.3.0` (`packages/core` `dependencies`) | **MIT** (`LICENSE.md` 確認済) | `decode.worker` 内：`meshoptimizer/decoder`（ネイティブ ESM・WASM 内蔵・`?url` 不要・`useWorkers()` 禁止） |
| glTF Draco 復号 | Google 公式 Draco ブラウザ版 `1.5.7` (`draco_wasm_wrapper_gltf` + `draco_decoder_gltf.wasm`) | **Apache-2.0** (`google/draco` `1.5.7/LICENSE` 同梱) | **`packages/core/vendor/draco/`**（`src/` 外配置で境界 AST チェック適合）に ESM ラッパー付で配置。`?url` → `fetch` → `wasmBinary` 注入 |
| Draco テスト生成用 | `draco3dgltf@1.5.9` (`packages/core` **`devDependencies` のみ**) | **Apache-2.0** | Node テストフィクスチャ生成専用（ランタイムコードから絶対 import しない） |
| PlayCanvas SOG v2 | 自前パーサ（ZIP + `DecompressionStream('deflate-raw')` + Worker WebGL2 ビット厳密 WebP 復号） | 外部依存なし | 専用 `splat` デコード Worker 内 |

- **依存ロック**：並列実装前にコーディネーターが `packages/core/package.json`・ルート `package-lock.json`・`packages/core/vendor/draco/`・`THIRD_PARTY_NOTICES.md` を確定させる（ロック競合防止）。
- **Apache-2.0 配布義務**：リポジトリルートに `THIRD_PARTY_NOTICES.md` を置き、ビルド成果物（`apps/web/public/THIRD_PARTY_NOTICES.md`）にも同梱する。

### スコープ境界（明示的限定）
- **SOG バージョン（C3）**：**SOG v2（`version === 2`）を必須サポート**とする。SOG v3（`version >= 3`）および未知上位バージョンは明示的に `code: 'unsupported_format'`（`'SOG v3 is not supported in this build'`）を返す。`model === '2dgs'` も `'unsupported_format'`、`model === 'antialiased'` は Stream B の `ANTIALIASED` フラグへマッピングする。
- **Streamed SOG（C1）**：Phase 1B では公式 **`lod-meta.json`（version 1）** のパース＋`environment` のロード＋予算（`<= 3,000,000` splat / 予算上限）に収まる**単一 LOD レベルの選択**（カメラ静止時のデバウンス付き再選択を含む）までとする。run 単位の増分ストリーミング（部分ページ有効マスク・差分 Arena パッチ）は Phase 1C に分離する。ローカルの非バンドル SOG フォルダ D&D も Phase 1B 対象外とする。
- **KTX2 / Basis Universal（I3）**：`extensionsRequired` に `KHR_texture_basisu` が含まれる GLB は `'unsupported_format'`、`extensionsUsed` のみの場合はテクスチャをスキップして頂点色/`baseColorFactor` フォールバック＋警告イベントを出力する（ネイティブ圧縮テクスチャ対応は Phase 1C）。

---

## 2. WASM ロード・ヒープ・Worker レーン共通規約（C7, I2, I12）

### 2.1 `?url` → `fetch` → `wasmBinary` 注入（`locateFile` 非依存）
- Module Worker（`{ type: 'module' }`）では `importScripts` や Emscripten 既定 `locateFile` に依存しない。
- 各 WASM デコーダは `wasmUrl`（Vite `?url`）を `fetch` して `ArrayBuffer` を取得し、ファクトリに `{ wasmBinary: new Uint8Array(buf) }` を渡す（`instantiateStreaming` の MIME 不一致時は `WebAssembly.instantiate(buf)` にフォールバック）。
- ファクトリは省略可能な `wasmBinary?: Uint8Array` 引数を受け取り、Vitest（`environment: 'node'`）では `fs.readFile` で読んだバイト列を注入して検証可能にする。
- **`optimizeDeps` の同期**：`apps/web/vite.config.ts` と `packages/core/test/browser/smoke.mjs` の双方で `optimizeDeps.include` / `exclude`（`laz-perf` 等）を完全に一致させる。

### 2.2 WASM ヒープ安全性 & Transferable 規約（I2）
- Emscripten の `ALLOW_MEMORY_GROWTH` 下では `_malloc` ごとに `HEAPU8` 等の TypedArray ビューが detach され得るため、**ビューをキャッシュせず操作直前に必ず再取得**する。
- **`WebAssembly.Memory` の `.buffer` は Transfer 不可**のため、必ず通常の JS `Uint8Array` / `Float32Array` / `Uint32Array` へコピーアウトしてから返却する。
- `finally` ブロックで `_free` / `delete()` / `destroy()` を必ず実行し、WASM メモリリークをゼロにする。
- Worker → Render 間 Transferable リストには `uvs`・`ImageBitmap`・`SplatDataset` (`streamA/streamB/streamC`) を含め、**同一 `ArrayBuffer` 参照を `Set` で重複排除**する（`DataCloneError` 防止）。
- WASM 初期化失敗・バイナリ取得失敗は `AssetLoadErrorCode: 'decoder_unavailable'` として返し、`'bad_header'` に丸めない。

### 2.3 デコードレーン分離（I12）
- 従来のストリーミング用デコード Worker 2 レーン（`copc-chunk`, `mesh`, `tileset-external` 用）に加え、**重い単発バルクデコード（`splat`：SOG / PLY / SPZ）専用の 3 本目のデコード Worker（バルクレーン）**を分離する（またはバルク処理中にストリーミングレーンを一切占有しない）。
- これにより数秒かかる大規模 SOG 展開中でも COPC / 3D Tiles ストリーミングが飢餓状態にならない。

---

## 3. 各ローダ詳細設計（`packages/core`）

### 3.1 COPC 実 LAZ デコード & `Blob.slice` ストリーミング（I1）
- **`lazDecoder` 公開オプションの扱い（#11）**：
  - `ViewerInitOptions.lazDecoder?: LazChunkDecoder` はカスタム上書き／テスト用に残すが、**未指定時はメインスレッド強制を行わず**、Worker + OffscreenCanvas モードのまま `decode.worker` 内蔵の `laz-perf` WASM を使用する（関数コールバックが明示指定された場合のみ従来どおりメインスレッドフォールバック）。
  - `canLoad` は `lazDecoder` 注入有無ではなく内蔵デコーダ利用可否（`decoders.laz.status !== 'error'`）で判定し、レガシー経路の `'An LAZ decoder is required...'` 警告を削除する。
- **レンジ読み出しと `source` 統一**：
  - `CopcChunk` および新規 `DecodeRequest` 種別 `'copc-chunk'` は `source: { kind: 'url'; url: string } | { kind: 'blob'; blob: Blob }` を受け取る。
  - ローカル `.copc.laz` では既存の `URL.createObjectURL` + Range fetch を廃止し、`blobRangeReader(blob)`（`blob.slice(start, end).arrayBuffer()`）で直接チャンク単位読み出しする（`Blob` は structured clone でゼロコピー参照渡しされる）。ファイル権限喪失等の `NotReadableError` は `'network'` へマップする。
- **LAZ 展開と座標・色の一貫性**：
  - `laz-perf` `ChunkDecoder.open(pdrf, recordLength, inPtr)` → `pointCount` 回 `getPoint(outPtr)` → `finally` で `_free` と `delete()`。対応 PDRF は 6 / 7 / 8（Extra Bytes 含む `recordLength` をそのまま渡す）。非 COPC の通常 LAS/LAZ は `'unsupported_format'` と分かりやすいメッセージを返す。
  - **座標変換順序の厳守**：既存 `decodeCopcChunk` の意味を変えず、**Z-up ノード AABB でそのまま 12B 量子化パッキング**し、軸変換は既存 `pointTransform(..., zUp = true)` のチャンク変換に任せる（パッキング前に `viewerFromZUp` を掛けると二重回転になるため禁止）。
  - **データセット単位の RGB シフト**：`resolveCopcColorShift`（root + depth 1 最大 9 チャンク標本）で決定した `colorShift` を `'copc-chunk'` リクエストへ渡す。標本で復号したルートチャンクの結果はキャッシュ再利用し二重デコードを避ける。

### 3.2 PlayCanvas SOG v2 & Streamed SOG（C1, C2, C3, I5, I6）
- **`.sog` ZIP パーサ（I6）**：
  - 末尾 `<= 65,557 B` を逆走査して EOCD (`0x06054b50`) を検出。ZIP64 番兵値（`0xFFFF` / `0xFFFFFFFF`）およびマルチディスクは `'unsupported_format'`。
  - 中央ディレクトリを解析し、各エントリは**ローカルファイルヘッダを読み直して** `nameLen` / `extraLen` を取得する（中央ディレクトリと `extraLen` が異なり得るため）。
  - 暗号化（bit 0）・圧縮方式 0/8 以外・重複エントリ名・サブディレクトリ階層は拒否する。bit 3（Data Descriptor）は中央ディレクトリのサイズを使用する。
  - 展開は `DecompressionStream('deflate-raw')` をストリーム読み出しし、**実展開バイト数を逐次加算**してエントリ宣言値・総量上限 `500 MiB`・エントリ上限 `256` を超過した瞬間に中断（ZIP bomb 防御）。
  - ローカル `.sog` ファイルは `Blob.slice` でランダムアクセスし、ZIP 全体を丸読みしない。
- **WebP ビット厳密復号（C2）**：
  - `OffscreenCanvas` 2D `getImageData()` は内部 premultiplied alpha 往復により `A < 255` 画素の RGB を破壊するため**使用禁止**。
  - ブラウザ Worker では **`OffscreenCanvas` WebGL2 コンテキスト**で `gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)`・`gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)` を設定し、`createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` を `texImage2D` → FBO `readPixels(RGBA, UNSIGNED_BYTE)` で厳密な生 RGBA バイト列を取得する（WebGL2 不可時は `ImageDecoder` + `VideoFrame.copyTo` フォールバック、`ImageBitmap` は即 `close()`）。
  - 復号前に WebP ヘッダ（VP8 / VP8L / VP8X）から幅・高さを検査し、上限（`8192×8192`）超過を事前拒否する（ピクセル bomb 対策）。
  - WebP デコーダは引数で注入可能とし、Vitest（Node）では RAW RGBA 注入、実ブラウザ（`phase1b.mjs`）では `alpha ∈ {0, 1, 2, 128, 252, 253, 254, 255}` を含むロスレス WebP フィクスチャで**全画素ビット完全一致**を自動検証する。
- **SOG v2 デコード & パッキング（I5）**：
  - `count <= W * H`、同一グループのテクスチャ寸法一致、`centroids.height === ceil(shN.count / 64)`、`count <= 3,000,000` を検証。
  - 座標系：PLY ローダと同一の `linear = diag(1, -1, -1)` を適用（同一 PLY から変換した SOG との位置・回転パリティをテスト）。
  - `means`：`q = (u << 8) | l` → `lerp(mins, maxs, q / 65535)` → `sign(n) * (exp(|n|) - 1)`。
  - `scales`：codebook は **log 領域**のため **`exp()` せずそのまま** Stream B の `logScale` (f16) へ格納。
  - `quats`（v2）：RGB は `(c / 255 - 0.5) * Math.SQRT2`、`A - 252` が省略成分添字（`0=w, 1=x, 2=y, 3=z`、成分順 **wxyz**）→ Stream B の `packQuaternion`（**xyzw** 順）へ並べ替え。
  - `sh0`：色は `0.5 + SH_C0 * codebook[idx]`、不透明度は `A / 255`。
  - `shN`（v2）：`centroids` は 1 行 64 エントリ・幅 `64 * coeffs`（bands 1/2/3 で 3/8/15 係数）、`u = (n % 64) * coeffs + c`。`labels` は 16bit（`r + (g << 8)`）。`bands < 3` の余剰係数は `128`（0 相当）で埋める。
  - 新設 `DecodeRequest 'splat'` でバルクレーンにて復号し、`streamA / streamB / streamC` を Transferable 返却する。
- **Streamed SOG（`lod-meta.json` v1 単一 LOD 選択）（C1）**：
  - 公式スキーマ `version: 1`, `lodLevels`, `environment?`, `filenames[]`, `tree`（`bound{min,max}`, `children?`, `lods: { [level]: { file, offset, count } }`）をパース。
  - 各 LOD レベルの総 splat 数と推定誤差（葉の bound 対角長 ÷ `cbrt(count)`）を算出し、現在のカメラ距離と splat 予算（`<= 3,000,000`）に収まる最高精細 LOD レベルを 1 つ選択し、そのレベルが参照する非バンドル SOG チャンク群（並列 fetch 上限 6）＋ `environment` をロード・統合する。
  - カメラ静止後デバウンス（`500 ms`）で別 LOD レベルが明確に有利になった場合のみ再選択（既存の全量再構築コストを 1 回に抑制）。

### 3.3 glTF Draco / Meshopt・入れ子 3D Tiles（C6, I3, I7）
- **glTF 入口ゲートと拡張許可リスト（I3）**：
  - `extensionsRequired` 許可リスト：`KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_meshopt_compression`, `KHR_mesh_quantization`, `KHR_texture_transform`, `EXT_texture_webp`, `KHR_materials_unlit`, `EXT_mesh_features`, `EXT_structural_metadata`。
  - `extensionsUsed` にあるだけで拒否する現行制限を解除。`KHR_texture_basisu` は `Required` なら拒否、`Used` のみならテクスチャ省略＋警告。
  - **複数 buffer / fallback buffer**：`EXT/KHR_meshopt_compression` の `fallback: true` buffer を受理し、展開済み bufferView を独立した `Uint8Array` として管理して `readAccessor` から参照できるようにする。
  - **Meshopt**：`MeshoptDecoder.ready` 待機後、`ATTRIBUTES / TRIANGLES / INDICES` と全フィルタ（`NONE / OCTAHEDRAL / QUATERNION / EXPONENTIAL / COLOR`）を `decodeGltfBuffer` で展開。`KHR_mesh_quantization` および `KHR_texture_transform`（`offset / scale / rotation`）を適用。
  - **Draco**：`GetAttributeByUniqueId` で `POSITION / NORMAL / TEXCOORD_0 / COLOR_0 / _BATCHID / _FEATURE_ID_n` と indices を展開。Draco の `attributes` マップにない属性は通常 accessor から取得。**origin 計算は必ずデコード済み位置配列から行う**（bufferView 無し accessor のゼロ配列バグ防止）。全 Draco オブジェクトを `finally` で `destroy()`。
  - **WebP テクスチャ**：`texture.extensions?.EXT_texture_webp?.source ?? texture.source` で画像参照を解決。
- **入れ子外部 `tileset.json`（C6, I7）**：
  - `content.uri`（および glTF 1.1 `contents[]` の先頭/有効要素）が `.json` で終わるタイルを受理し、ノードに `externalState: 'unexpanded' | 'loading' | 'expanded' | 'failed'`・`externalUri`・`externalDepth`・`ancestorUrls` を保持。
  - **`GlobalBudgetManager.traverse` の修正（C6）**：`externalState === 'unexpanded' || externalState === 'loading'` のノードは **`ready = false`** とし（空 `children.every(ready)` の vacuous truth による REPLACE 穴を完全防止）、SSE 到達時に `unexpanded` ノードへ展開要求を発行する。
  - **座標・属性継承**：外部タイルセット展開時は**親の ENU アンカー（`viewerFromWorld`）**・累積 `transform`・`refine`（子ルート未指定時）を厳密に引き継ぐ。相対 URI は外部フェッチの `response.url` 基準で解決。
  - **安全ガード & 状態遷移**：
    - **祖先パス**単位での循環検出（合法的なダイヤモンド参照は許可）。
    - 最大ネスト深度 `16`、総ノード数上限 `50,000`、JSON サイズ上限 `64 MiB`。
    - 外部タイルセットの `implicitTiling` / 未対応 `extensionsRequired` も拒否。
    - `AbortController` 中断時は `'failed'` ではなく **`'unexpanded'`** へ戻す。404/ネットワーク失敗は既存 `RETRY_DELAY_MS` / `MAX_RETRIES` に乗せる。
    - ID（`parentId + '/' + i`）は再展開でも安定。レイヤーごとの複製木へアタッチし `owners.set(...)` を維持する。

### 3.4 32B 頂点・マテリアルテーブル・遅延 `texture_2d_array`・EDL マスク整合（C4, C5, I4）
- **32B 頂点レイアウト（8 × `u32`）**：
  - `w0..w5`：既存（位置・法線・頂点色・featureId）を維持。
  - `w6`：`(matSlot << 16) | (chunkSlot & 0xFFFF)`（`matSlot = 0xFFFF` でテクスチャなし）。**`MeshArena.reserve()` を `(w6 & 0xFFFF0000) | (chunkSlot & 0xFFFF)` に修正し、ストライドを 7 → 8 ワードに変更。**
  - `w7`：`pack2x16unorm(uNorm, vNorm)`（マテリアル単位の UV 範囲で `[0, 1]` 正規化、負値・リピート UV も 16bit 精度をフル活用）。
  - **頂点アリーナ容量**：`MeshArena` の頂点バイト予算を **`32 / 28` 倍**に拡張し、Phase 0-C（`city_hlod` 50k）と同一の頂点常駐数・退避挙動を維持する（VRAM 増加分 `+8.5 MiB` 前後を回帰ゲートに明示計上）。
- **マテリアルテーブル（Storage Buffer、`32 B / entry`）**：
  - `{ uvOffset: vec2f, uvScale: vec2f, layer: i32, flags: u32, alphaCutoff: f32, _pad: f32 }`
  - `flags`：`bit0..1 = wrapS` (`0=REPEAT, 1=CLAMP, 2=MIRROR`), `bit2..3 = wrapT`, `bit4 = alphaMask`, `bit5 = alphaBlend`, `bit6 = unlit`。
- **遅延確保 `texture_2d_array<f32>`（C4）**：
  - **起動時は `1×1×1` ダミーテクスチャ**（`rgba8unorm`, 白画素 1px, VRAM 実質 0B）でバインドグループを構成。テクスチャなしの Phase 0-C 4 条件では VRAM 増加ゼロ。
  - 最初のテクスチャ付きアセットをアップロードする時点で本体（`512×512 × N 層`・10 ミップレベル、`RENDER_ATTACHMENT | COPY_DST | TEXTURE_BINDING`）を**遅延確保**し、`RenderBundle` を 1 回だけ `invalidate()` する。
  - **層数 `N` の予算導出式**：1 層（ミップ込）≈ `1.333 MiB`。
    `N = clamp(floor((vramBudgetMb * 0.125) / 1.333), 16, min(256, device.limits.maxTextureArrayLayers))`
    （例：`vramBudgetMb = 512` → `N = 48` 層 ≈ `64 MiB`、`1024` → `N = 96` 層 ≈ `128 MiB`）。
  - **VRAM 追跡 & LRU 統合**：`ResourceCategory` に `'scene-texture'` を追加して `GpuResourceTracker` へ計上。`GlobalBudgetManager` の `meshOccupancyRatio = max(vertexOcc, indexOcc, textureLayersUsed / textureLayersCapacity)` とし、水位超過時に LRU 退避されたタイルのテクスチャスロットを解放する。
  - **スロット枯渇時フォールバック**：可視タイルだけで全 `N` 層が埋まった場合、新規タイルは `layer = -1`（テクスチャなし・`baseColorFactor * vertexColor` 描画）でロードを成功させ警告を 1 回記録する（描画欠落させない）。
  - **ミップ生成・アップロード予算・メモリ解放**：
    - デコード前に画像ヘッダ（PNG IHDR / JPEG SOF / WebP VP8/VP8L/VP8X）で寸法を検査し、`> 8192×8192` は事前拒否。
    - テクスチャ書き込みとレンダーパスによるミップ生成コストを `UPLOAD_BYTES_PER_FRAME`（`8 MiB`）に計上。
    - `ImageBitmap` はアップロード完了・abort・退避・`preparedMeshes` 破棄のすべての経路で必ず `close()` する。
- **EDL マスク維持 & カラースペース & WGSL Uniformity（C5, I4）**：
  - **EDL マスク絶対維持**：`fsMesh` の出力は**常に `vec4f(shadedRgb, 0.0)`（`color.a = 0.0`）**とし、テクスチャの α は `alphaMask` の `discard`（および `alphaBlend` 時の Bayer ディザ閾値）のみに使用する。メッシュ画素に EDL が絶対に掛からないことをテストで検証する。
  - **カラースペース**：既存ディスプレイ参照パイプラインと整合させるため `rgba8unorm` 生値としてサンプルし、`baseColorFactor * vertexColor * texel.rgb` にライティングを乗算する（`0x80` グレーテクスチャ × 白頂点色 × `light = 1.0` → 出力 `0x80` を画素テストで保証）。
  - **WGSL Uniformity**：`fsMesh` 先頭で wrap 前の UV から `let ddx = dpdx(rawUv); let ddy = dpdy(rawUv);` を一様計算し、wrap 適用後に `textureSampleGrad(uTexArray, uTexSampler, wrappedUv, max(mat.layer, 0), ddx, ddy)` を無条件呼び出し → `select` で適用する。
  - **Pick パス整合**：`fsMeshPick` もバインドグループ 0 からテクスチャを参照し、`alphaMask` 材質時は `textureSampleLevel(..., 0.0)` で α 判定 `discard` を行う（3×3 ピック拡大投影による LOD ずれを防止）。

---

## 4. `@webviewer/core` ↔ `apps/web` 確定 API 契約（I11）

```ts
// 1. AssetLoadErrorCode 拡張
export type AssetLoadErrorCode =
  | 'too_large'
  | 'unsupported_format'
  | 'bad_header'
  | 'truncated'
  | 'network'
  | 'decoder_unavailable';

// 2. DecoderCapabilities（ステータス型）
export type DecoderStatus = 'available' | 'ready' | 'error';

export interface DecoderCapabilityEntry {
  status: DecoderStatus;
  initMs?: number;
  error?: string;
}

export interface DecoderCapabilities {
  laz: DecoderCapabilityEntry;
  draco: DecoderCapabilityEntry;
  meshopt: DecoderCapabilityEntry;
  sog: DecoderCapabilityEntry;
}

// CapabilityReport へ追加
export interface CapabilityReport {
  // 既存フィールド維持 +
  decoders?: DecoderCapabilities;
}

// 3. AssetLoadEvent 拡張
export type AssetFormat = 'ply' | 'spz' | 'sog' | 'streamed-sog' | 'copc' | 'glb' | '3dtiles';

export interface AssetLoadEvent {
  // 既存フィールド維持 +
  format?: AssetFormat;
  formatVersion?: string;      // 例: 'sog-v2', 'copc-1.0', 'tileset-1.1', 'glb-2.0'
  compression?: string[];      // 例: ['laz'], ['draco'], ['meshopt']
  textureCount?: number;       // 単体 GLB 時のみ設定（3D Tiles は BudgetTelemetry で報告）
}

// 4. BudgetTelemetry 拡張
export interface BudgetTelemetry {
  // 既存フィールド維持 +
  textureLayersUsed: number;
  textureLayersCapacity: number;
  externalTilesetsExpanded: number;
  externalTilesetMaxDepth: number;
  externalTilesetFailures: number;
}

// 5. AddLayerSource 拡張（任意 formatHint + core 側での内容スニッフィング）
export type AddLayerSource =
  | { type: 'url'; url: string; formatHint?: AssetFormat }
  | { type: 'file'; name: string; file: Blob; formatHint?: AssetFormat }
  | { type: 'synthetic'; preset: 'point_octree' | 'city_hlod' | 'splats' };
```

- **形式判定責務（#13）**：
  - UI（`apps/web`）はファイル名・URL から推奨 `kind` / `formatHint` を推定（`.copc.laz` の二重拡張子、`.sog`、`lod-meta.json`、`meta.json`、`tileset.json`、`.glb`、`.ply`、`.spz` に対応）。
  - **最終判定は `@webviewer/core` 側で内容ベース**に行う（JSON の場合は先頭解析で `asset.version` → `3dtiles`、`means` → `sog`、`tree` + `filenames` → `streamed-sog` を識別）。

---

## 5. テスト・フィクスチャ・回帰ゲート・並列担当境界（I8, I9）

### 5.1 合成実バイナリフィクスチャ（`packages/core/test/fixtures/`、各 <= 1 MiB）
- 生成スクリプトを `packages/core/test/fixtures/generate-phase1b-fixtures.mjs` に配置し、すべて決定的な合成データとする：
  1. **実 LAZ COPC（`.copc.laz`）**：PDRF 6/7/8 の実 LAZ 圧縮チャンク（または `laz-perf` エンコード互換チャンク）を含む最小 COPC 1.0 ファイル。
  2. **SOG v2（`.sog` ZIP + 非バンドル `meta.json` + Streamed SOG `lod-meta.json`）**：合成 PLY から生成した真のロスレス WebP（`alpha ∈ {0, 1, 2, 128, 252, 253, 254, 255}` のビット一致検証用画像を含む）および 2 段階 LOD ツリー。
  3. **Draco 圧縮 GLB**（`draco3dgltf@1.5.9` エンコーダ生成）＋ **Meshopt 圧縮 GLB**（`meshoptimizer@1.3.0/encoder` 生成、`KHR_mesh_quantization` + `KHR_texture_transform` + fallback buffer 付）＋ **テクスチャ付 GLB**（`0x80` グレー PNG / `EXT_texture_webp` / `MASK` α 切り抜き）。
  4. **入れ子 3D Tiles 群**：A→B→C 正常ネスト（累積 transform + 親 ENU アンカー継承）、A→B→A 循環、自己参照、深さ 17、ダイヤモンド参照、REPLACE 親＋未展開子。

### 5.2 回帰ゲート（Phase 0-C 基準 `reports/phase-0c/bench-*.json`、`layers` 経路）
- `frameTimeMs.p95`：`<= +3%`
- **`passGpuMs.scene` p95**：`<= max(+5%, +0.20 ms)`（基準：`city_hlod` 2.82 ms / `integrated-4k` 2.42 ms）
- **`vramPeakBytes`**（テクスチャなし 0-C 4 条件）：`<= baseline + 10 MiB`（32/28 頂点アリーナ拡張分のみ許容）、かつ `vram.byCategory['scene-texture'] <= 4096`（1×1×1 ダミーのみ）
- **`bundleRecordCount`**：安定（ダミー→本体遅延確保時の再記録はちょうど 1 回のみ）
- `uncapturedErrorCount === 0`、`rtAllocationDelta === 0`、`?limits=default` 通過。
- `packages/core/test/browser/phase1b.mjs` を新設し、`smoke.mjs` の既定 `modes` へ `'phase1b'` を追加する。

### 5.3 並列担当境界（厳格分離）
- **コーディネーター（事前作業）**：
  - `packages/core/package.json` へ `laz-perf@0.0.7` / `meshoptimizer@1.3.0`（`dependencies`）、`draco3dgltf@1.5.9`（`devDependencies`）を追加し `npm install` で `package-lock.json` 確定。
  - `packages/core/vendor/draco/`（Google 1.5.7 ブラウザ版 JS ESM ラッパー＋WASM＋LICENSE）および `THIRD_PARTY_NOTICES.md` を配置。
- **Codex Sol（`gpt-6.2-sol`, `--effort high`）— `packages/core/**` のみ**：
  - 上記 §2〜§5.2 のコア実装（`laz-perf` COPC + `Blob.slice`、SOG v2 + `lod-meta.json` + WebGL2 ビット厳密 WebP + バルクレーン、Meshopt/Draco + glTF 拡張 + 入れ子 `tileset.json`、32B 頂点 + マテリアルテーブル + 遅延 `texture_2d_array` + EDL α=0 保証、API 型拡張）
  - 合成フィクスチャ生成、Vitest ユニットテスト、`packages/core/test/browser/phase1b.mjs`、`smoke.mjs` 統合（`optimizeDeps` 同期含む）。
- **Codex Luna（`gpt-6-luna`）— `apps/web/**` のみ**：
  - `LayersPanel.tsx` / `Viewport.tsx`：`.sog` / `.copc.laz` のファイル選択 & D&D、二重拡張子・`lod-meta.json`・`meta.json`・`tileset.json` の推奨 `kind` / `formatHint` 判定。
  - `TelemetryHud.tsx`：デコーダステータス（`LAZ / Draco / Meshopt / SOG`）表示、テクスチャスロット使用量・外部タイルセット展開数表示、ロード結果バナーへの `format` / `formatVersion` / `compression` / `textureCount` 表示（厳格 UTF-8 / ASCII 安全記号）。
  - `apps/web/vite.config.ts`：`optimizeDeps` を `smoke.mjs` と一致させ、`apps/web/public/THIRD_PARTY_NOTICES.md` 配置、`npm run build && vite preview` で WASM アセット（HTTP 200 / `application/wasm` / COEP 適合 / Worker 内解決）を実確認。
