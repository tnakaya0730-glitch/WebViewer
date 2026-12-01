# Phase 1C（描画・ストリーミング基盤完成）設計仕様 & インターフェース契約（Rev.2 — Claude 設計レビュー全件反映済）

> 本ドキュメントは **Phase 1C（純・描画ストリーミング基盤の完成：Streamed SOG ページ単位増分ストリーミング＋KTX2 / Basis Universal GPU ネイティブ圧縮テクスチャ）** の確定設計および `@webviewer/core` ↔ `apps/web` 契約です。
> Rev.1 に対する Claude Opus 5.5 (`xhigh`) 設計レビュー（Critical 5 / Important 14 / 16 項目チェックリスト）をすべて反映しています。
> すべての外部依存は **許容ライセンス（MIT / Apache-2.0 / BSD-3-Clause）** に限定し、WebGPU 既定 limits（`?limits=default`）・COOP/COEP・Phase 1B/0-C 回帰ゲートを維持します。

---

## 1. Phase 1C の 2 本柱と依存・ライセンス方針（I7, #11, #15）

### 採用外部コンポーネント（すべて許容ライセンス・新規 npm 依存ゼロ）
| 機能 | 入手元 / バージョン / SHA-256 | ライセンス | 配置 / ロード方式 |
|---|---|---|---|
| KTX2 ヘッダ・DFD 事前検証 | 自前軽量バリデータ（約 40 行、`ktx-parse` 不使用） | 外部依存なし | `decode.worker` 内（`<= 32 MiB` 上限・`1..8192`・`vkFormat===0`・`DFD colorModel ∈ {163,166}`） |
| KTX2 / Basis Universal トランスコーダ | `three@0.175.0` `examples/jsm/libs/basis/` (`basis_transcoder.js` sha256 `8478b5b6...`, `basis_transcoder.wasm` sha256 `6cf17dc8...`) | **Apache-2.0**（`basis_universal`）＋ 内蔵 **Zstandard**（**BSD-3-Clause**） | `packages/core/vendor/basis/`（`src/` 外配置・Apache-2.0 §4(b) 改変明記・`typeof require` ガード付純 ESM ラッパー＋`?url`→`fetch`→`wasmBinary` 注入） |
| Streamed SOG 増分ストリーミング | 自前実装（`SplatPipeline` / `SubPageAllocator` / `StreamedSog` / 4 番目の専用デコードレーン） | 外部依存なし | `render.worker`（プランナ）＋ 専用 `'splat-stream'` デコード Worker |

- **ライセンス通知更新（#15）**：ルート `THIRD_PARTY_NOTICES.md` および `apps/web/public/THIRD_PARTY_NOTICES.md` の許容ライセンス表記を `MIT / Apache-2.0 / BSD-3-Clause` とし、Binomial `basis_universal`（Apache-2.0）と内蔵 Zstandard（BSD-3-Clause 全文）を追記する。改変した `basis_transcoder.mjs` 先頭に Apache-2.0 §4(b) の改変通知を記載する。

---

## 2. Pillar 1：Streamed SOG ページ単位増分ストリーミング確定設計（C1〜C5, I1〜I6, I14）

### 2.1 公式マニフェスト準拠の階層 REPLACE LOD モデル（C4, #1）
- **マニフェスト受理規則**：
  - `version === undefined || version === 1` を受理（PlayCanvas `splat-transform` #261 以前の `version` 未付与アセットにも対応）。`version >= 2` や `model === '2dgs'` は `'unsupported_format'`。
  - `node.children` は任意の非負長（`length >= 0`、二分木限定を撤廃）。`count === 0` の LOD 範囲は空（スキップ）として扱う。
  - `hierarchical: true` マニフェスト（内部ノードの `node.level` / `lods` を持つ形式）を直接受理する。
  - フラット形式（葉のみに `lods` を持つ形式）は PlayCanvas Engine `buildLodTree()` と同等に **階層 REPLACE 木（1 ノード = 1 レベル、子範囲が同一ファイル内で連続する場合に親範囲を生成、葉の `lods` 各レベルを親子チェーン化）へ正規化**する。
- **排他不変条件**：
  - 「**いかなるノードも、自身の祖先または子孫と同時に `uActivePages` でアクティブになってはならない**」（旧「同一ノードの 2 LOD 排他」を階層 REPLACE 一般形へ拡張）。
  - 親は視錐台内にある子のデータがすべて常駐するまで描画を維持し、単一フレームで親子を原子置換する。データを持つ子が視錐台内にいない場合は親を維持する。

### 2.2 `SplatPipeline` 2 層 API & 固定容量ストリーミングモード（C1, C2, I2, #2, #3, #6）
- **2 層 API 分離（C1）**：
  - `prepareStatic(settings, source, setTruncated?)`：構造変更（レイヤー追加/削除・SH 次数変更・VRAM 予算変更）時のみ実行。
  - `applyStreamingPlan(plan)` / `uploadStreamingPages(budgetBytes)`：**毎フレーム呼び出し可能なゼロ再確保パス**。物理 Arena・ワークバッファを一切再作成せず、新規サブページへの `queue.writeBuffer` と `uPageTable` / `uActivePages` の更新のみを行う。
  - `LayerManager` に不変参照の **`StreamedSplatSource` ハンドル** を導入し、ストリーミング中の LOD 切替で `structureRevision` が増えず `prepareStatic()` が発火しないようにする。
- **固定容量ストリーミングモード & `arenaReallocationCount`（C2, I2）**：
  - Streamed SOG レイヤーが 1 つ以上存在する場合は、ユーザーレイヤーでも **固定容量ストリーミングモード** を有効化する。
  - 容量は `vramBudgetMb` から導出し、物理 `65,536` 要素ページ単位に切り上げる。`512 MB` は `1,000,000` スプラット（`256` サブページ）、`1024 MB` は `2,500,000`（`624` サブページ）、`2048 MB` は `5,500,000`（`1,344` サブページ）に対応する。ストリーミング時は `ProjectedSplat` の `24 B` ストライドを使い、WebGPU の `maxStorageBufferBindingSize` と `maxBufferSize` の小さい方に収まる物理ページ数までに制限する。非ストリーミングの固定容量は `2,500,000` スプラットを上限とする。
  - **ワークバッファの事前確保はストリーミングモード時のみ（I2）**。非ストリーミング（Phase 0-C プリセット／レガシー／静的単体レイヤー）では既存のサイズ計算を維持する。ストリーミングモード時は `mask / counts / offsets / supers` を `16 blocks × 2,048 entries = 32,768 blocks`（`mask = 1 MiB`）へ事前確保し、`chunkTable` も上限チャンク数へ事前確保する。
  - **デフォルト limits 制約（I14）**。`csProjectSh3Split` はデフォルト上限の 8 storage buffer を使用する。`uPageTable` は両モードで `65,536 B`（4,096 エントリ）の uniform buffer 1 本を使う。`uActivePages` はストリーミング時に `32,768 B`（2,048 エントリ）、非ストリーミング時に `16,384 B`（1,024 エントリ）を確保する。
  - **テレメトリ計上（C2）**：`ArenaPageAllocator.grow()` および `SplatPipeline` の再生成回数を `BudgetTelemetry.arenaReallocationCount` に合算する。構造イベント（レイヤー追加/削除、VRAM 予算変更、`0→3` SH 再ストリーミング）のみ再確保を許容し、**定常ストリーミング（カメラ移動・LOD 切替・LRU 退避）中は `arenaReallocationCount` 増分 === 0** を厳格な不変条件とする。

### 2.3 物理 `65,536` ページ維持 + `4,096` サブページ割当 & デッドロック防止（C5, I1, #4）
- **`ArenaLayoutConstants.pageSizeElements = 65_536` は絶対に変更しない（I1）**（Phase 0-C 合成シーン・Stream C `splitPage` 境界・既存テスト互換を 100% 維持）。
- `SubPageAllocator` はストリーミング用物理ページを **`16 × 4,096` 要素のサブページ** に分割する。各サブページは 256 B アラインで、Stream C の `splitPage` 境界内に収まる。
- Streamed SOG と共存する静的レイヤーの論理エントリも最大 `4,096` 要素に分割し、`(maxBlocks, activePages)` ディスパッチの `maxBlocks` を `16`（`4,096 / 256`）に揃える。
- **ページと論理エントリの予算管理（C5）**
  - 定常予算は `plannerBudgetSubPages = capacitySubPages - headroomSubPages` とする。`headroomSubPages = max(ceil(capacitySubPages * 0.125), maxRefinableChildSubPages)` を転送用に残す。定常予算には静的レイヤーとアクティブなストリーミングページを計上し、切替候補の増加分を予約する。
  - プランナは未常駐の転送分が空き・退避可能・退職待ちの物理サブページ数に収まり、必要な論理スロット数が空き・退職待ちの論理スロット数に収まることを確認する。精細化の子グループは転送用ヘッドルームに収める。
  - 予算不足で精細化や視錐台内の未描画領域の読み込みが止まった場合は、優先度の低い独立したサブツリーを粗い LOD に切り替えて空きを作る。要求元と祖先・子孫関係にあるサブツリーは対象外とし、切替が完了するまで削減分を定常予算に繰り入れない。
  - 精細化と未描画領域の読み込みは通常の視錐台を使い、描画中のカットは幅と高さを `1.25` 倍に広げた視錐台まで保持する。有効なレイヤーのルートが静的領域を除く定常予算の半分に収まる場合、画面外のルートは最粗 LOD を描画対象として保持する。LRU 退避では描画中と読み込み要求中のページを保護し、キャッシュ済みのルートより先に子孫を退避する。
  - 精細化では視錐台内で SSE のしきい値を満たす子孫へ最大 `5` 段進み、転送用ヘッドルーム内で最大 `16` ブランチを選ぶ。置換先の全ページが揃ったフレームで一括して切り替える。連続したデコード失敗で再試行上限に達した場合は `15`、`30`、`60`、最大 `120` 秒の間隔で再試行する。
  - ストリーミング時のハード上限は `MAX_ACTIVE_PAGES = 2,048`、`MAX_LOGICAL_PAGES = 4,096`、`MAX_SCAN_ELEMENTS = 8,388,608`。物理サブページは最大 `2,048` 枚であり、静的エントリと合わせて 1 本のページテーブルに収まる。

### 2.4 論理スロット寿命・原子切替・遅延退職プロトコル（C3, I3, I4, #5, #7, #8）
- **4 つの必須不変条件（C3）**：
  1. **1 論理スロット = 1 物理サブページ寿命**：新しい LOD / ノードには必ず未使用の論理スロット（`uPageTable` インデックス）を新規割当し、退職完了するまで既存スロットを上書き・再利用しない。
  2. **ソート実行フレーム限定切替**：切替（`uActivePages` 更新）は **GPU ソートを記録するフレームでのみ適用**する（切替準備完了時はソートを強制実行するか、次回のソート実行フレームまで切替を遅延する）。これにより、古い `sortedRefs` が上書き済みの `uPageTable` を参照してゴミを描画するハザードを 100% 根絶する。
  3. **全解放に対するエポック退職**：`SubPageAllocator` のすべての解放を `ArenaPageAllocator` と同じエポックキューに載せ、**そのスロットを除外した最初の GPU ソート提出の `queue.onSubmittedWorkDone()` 完了後**に物理サブページと論理スロットを同時にフリーリストへ返却する（旧 `spareSlots` 限定の `completeSort` 条件を撤廃）。
  4. **退職待ちスロットの扱い**。退職待ちスロットは転送の計画に見込める。割当とアップロードには、除外ソートの完了後にフリーリストへ戻ったスロットを使用する。
- **SH 次数切替ポリシー（I3, #7）**：
  - `degree === 3` 要求時はすべてのストリーミングページアップロード時に Stream C も書き込む（`shN` 無しノードは `0x80` 埋め）。
  - `3 → 0` 切替はパイプライン切替のみ（再アップロード 0）。
  - `0 → 3` 切替は Stream C を確保し、常駐ノードを再ストリーミングする（構造イベント扱いとして明記）。
- **CPU ソートバックエンド方針（I4, #8）**：
  - Streamed SOG レイヤーが存在する場合は **GPU ソート専用** とする（ユーザーが CPU ソートを選択している場合もストリーミングレイヤー稼働中は GPU ソートを自動適用し、テレメトリに明示する。静的・プリセット・レガシー単体レイヤーは従来どおり GPU/CPU 両対応を維持）。

### 2.5 デコードトポロジ & 共有 8 MiB/frame アップロード予算（I5, I6, #9, #10）
- **レンダー Worker 側プランナ＋第 4 専用 `'splat-stream'` デコードレーン（I5）**：
  - `lod-meta.json` のツリー保持と毎フレームのフラスタム＋SSE プランナは **`render.worker` 側** で実行する（旧 500 ms 静止デバウンスを廃止し、カメラ移動・アニメーション・ベンチマーク中も連続ストリーミング可能に）。
  - デコード Worker を 4 本目（`'splat-stream'` 専用レーン）として追加し、バルク単発ロード（PLY / 単体 `.sog`）による飢餓を完全に分離する。
  - `'splat-stream'` レーンはステートレス要求 `{ type: 'sog-file', url, ranges[] }` を受け、**ファイル単位デコード済 LRU キャッシュ（上限 `64 MiB`）** を保持して要求範囲の `streamA / streamB / streamC` だけを Transferable 返却する。
  - 同一 URL に対する需要を参照カウント管理し、1 ノードの Abort で他ノードがまだ必要とするファイルフェッチを誤中断しない。
- **共有アップロード予算 & オンデマンド再アーム（I6）**：
  - 点群・メッシュ・スプラットの 3 種で **単一の `UPLOAD_BYTES_PER_FRAME = 8 MiB` 予算** を共有する（1 フレーム最大アップロード総量が 8 MiB を超えない）。
  - デコード完了・未完了アップロード残あり・退職完了でフリーページが戻ったタイミングで `scheduler.invalidate('data')` を呼び、静止かつ収束後は rAF を完全停止させる。

---

## 3. Pillar 2：KTX2 / Basis Universal 圧縮テクスチャ確定設計（I7〜I12, #11〜#13）

### 3.1 `basis_transcoder` ベンダー化・軽量検証・パイプライン接続（I7, I12, #11）
- **ベンダー配置（`packages/core/vendor/basis/`）**：
  - `three@0.175.0` の `basis_transcoder.js`（sha256 `8478b5b6d6b74e7d3082b89f6417321d8d1dc0307f2b30d4484bb11b441696a1`）と `basis_transcoder.wasm`（sha256 `6cf17dc889352c42e9acf8897107978d127005fe3386c36a0e3845e27967630a`）を配置。
  - `basis_transcoder.mjs` には Apache-2.0 §4(b) 改変通知コメント・`typeof require === 'function'` ガード・`export default BASIS;` を付与（`basis_transcoder.d.mts` 同梱）。
  - 初期化時に必ず `module.initializeBasis()` を 1 回呼び出し、`module.transcoder_texture_format` から `cTFETC2_RGBA === 1`, `cTFBC7_RGBA === 6`, `cTFASTC_4x4_RGBA === 10`, `cTFRGBA32 === 13` をランタイムアサートする。
- **自前 KTX2 バリデータ（約 40 行、`ktx-parse` 不使用）**：
  - ファイルサイズ上限 `<= 32 MiB`、KTX2 12B マジック、`vkFormat === 0`、`typeSize === 1`、`1 <= width, height <= 8192`、`pixelDepth === 0`、`layerCount === 0`、`faceCount === 1`、`1 <= levelCount <= 14`、`supercompressionScheme ∈ {0, 1, 2}`、レベルインデックス範囲検査、DFD `colorModel ∈ {163 (ETC1S), 166 (UASTC)}` を WASM 投入前に検証。
  - WASM 展開時にも `isValid()`・`!isHDR()`・`getFaces() === 1`・`getLayers() === 0` を再検証し、`finally` で `close()` と `delete()` を必ず実行。
- **デコードレーンへの形式伝達 & `MeshImage` 保持（I7, I12）**：
  - `device.features` から最適ターゲット（`bc7-rgba-unorm` → `astc-4x4-unorm` → `etc2-rgba8unorm` → `null`）を決定し、`DecodePool` 経由でデコードレーンへ渡す。
  - `MeshImage` に圧縮バリアント `{ kind: 'compressed', format, width, height, mipLevels: Uint8Array[] }` を追加し、Transferable 重複排除・単体 GLB 再ロード時の保持に対応。
  - `glbLoader.ts`：`KHR_texture_basisu` を `extensionsRequired` 許可リストへ追加。画像ソース優先順は `basisu -> EXT_texture_webp -> source`。`extensionsRequired` に含まれる状態でトランスコーダが失敗した場合は黙って無テクスチャにせず `code: 'decoder_unavailable'` で明示失敗させる。

### 3.2 `writeTexture` 規約・共有テクスチャ予算・4 B ダミー共有（I8〜I11, #12, #13）
- **`queue.writeTexture` 規約（I8）**：
  - 圧縮アトラスの usage は **`GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING` のみ**（`RENDER_ATTACHMENT` を絶対に付けない）。フォーマットは非 sRGB（`bc7-rgba-unorm` / `astc-4x4-unorm` / `etc2-rgba8unorm`）で既存ディスプレイ参照 `rgba8unorm` と色空間を一致させる。
  - 全 10 ミップ（`512×512` → `1×1`）を `(layer, level)` ごとに `writeTexture` で直接転送。`copySize = [max(4, ceil(w/4)*4), max(4, ceil(h/4)*4), 1]`（`2×2`・`1×1` ミップは `[4, 4, 1]`）、`bytesPerRow = blocksWide * 16`、トランスコードサイズ一致 `=== blocksWide * blocksHigh * 16` をアサート。
  - 1 層サイズ = **`349,552 B`**（非圧縮 `1,398,100 B` のちょうど 1/4）。
  - 寸法ルール：`512×512`（10 mip）または正方形 `> 512×512`（`512×512` 以降のミップ列が存在）はネイティブ圧縮直転送。それ以外は **`>= 512` 最小レベル**（なければレベル 0）を `cTFRGBA32` で復号し既存 `rgba8unorm` 配列へフォールバック。
- **共有テクスチャ予算 `T = 12.5%` & 種類別遅延確保（I9）**：
  - `MeshTextures.prepare(kind: 'rgba' | 'compressed')` を種類別に遅延確保する（KTX2 のみのシーンで非圧縮アトラスを作らない！）。
  - 共有予算 `T = Math.floor(vramBudgetMb * 1024 * 1024 * 0.125)`（512 MB 時 `64 MiB`）：
    - 最初に起動したアトラスへ満額割当：非圧縮 `floor(T / 1,398,100) = 48 層`、圧縮 **`floor(T / 349,552) = 191 層`**（`<= 64 MiB` 厳守）。
    - 両方混在して 2 つ目が起動した場合は `max(minLayers, floor((T - firstBytes) / layerBytes))`（`minLayers = 16` 非圧縮 / `32` 圧縮 → 混在時最大でも約 16.6%）。
  - アップロード予算は画像ごとの実バイト数（`349,552 B` vs `1,398,100 B`）を計上。`meshOccupancyRatio` とテクスチャ優先退避は両アトラスの max を参照。Material `bit 7`（`128u`）は `MeshTextures.reserve()` 内で設定する。
- **共有 4 B ダミー & WGSL Uniformity（I10, I11）**：
  - Bind Group 0 に `@binding(7) var uCompressedTexArray: texture_2d_array<f32>;` を追加し、起動時は **既存の `1×1×1` `rgba8unorm` ダミービュー（4 B）を `@binding(5)` と `@binding(7)` の両方にバインド**して参照カウント管理する（両アトラスが有効化されたときのみダミー破棄）。これによりテクスチャなしシーンの **`scene-texture === 4 B`** を完全維持する！
  - `fsMesh` 先頭で `dpdx(rawUv)` / `dpdy(rawUv)` を一様計算し、`if (mat.layer >= 0)` 内で `(mat.flags & 128u) != 0u` に応じて片方の配列のみ `textureSampleGrad` を呼ぶ（テクスチャなしメッシュはサンプル 0 回、常に `color.a = 0.0`）。`fsMeshPick` も両配列に `textureSampleLevel(..., 0.0)` で `alphaMode: MASK` 整合。RenderBundle 再記録は各アトラス初回起動時 1 回ずつ（最大 2 回）。

---

## 4. `@webviewer/core` ↔ `apps/web` 確定 API 契約（N2, N6）

```ts
export interface DecoderCapabilities {
  laz: DecoderCapabilityEntry;
  draco: DecoderCapabilityEntry;
  meshopt: DecoderCapabilityEntry;
  sog: DecoderCapabilityEntry;
  ktx2: DecoderCapabilityEntry;
}

export interface CapabilityReport {
  // 既存フィールド維持 +
  // undefined = WebGPU 未初期化/非対応、null = アダプタに BC/ASTC/ETC2 なし、文字列 = 採用圧縮形式
  compressedTextureFormat?: 'bc7-rgba-unorm' | 'astc-4x4-unorm' | 'etc2-rgba8unorm' | null;
}

export interface BudgetTelemetry {
  // 既存フィールド維持 +（benchmark.ts へもマッピング）
  compressedTextureLayersUsed: number;
  compressedTextureLayersCapacity: number;
}

export interface SplatTelemetry {
  // 既存フィールド維持 +
  datasetTotalSplats?: number;          // Streamed SOG 総スプラット数（例: 12,000,000）
  residentPages?: number;               // 常駐ストリーミング 4,096 要素サブページ数
  activePages?: number;                 // uActivePages エントリ総数（静的＋ストリーミング）
  streamingEvictionsTotal?: number;     // Splat LRU 退避累計（サブページ単位）
  splatUploadBytesThisFrame?: number;   // 直近フレームの Splat アップロードバイト数
  cutoversTotal?: number;               // 原子 LOD 切替累計回数
  pendingRetirePages?: number;          // GPU ソート完了待ちの退職サブページ数
  logicalSlotsInUse?: number;           // 静的・常駐（アクティブとキャッシュ）・退職待ちの論理スロット数（上限 4,096）
  refineBlockedByBudget?: number;       // 予算/ヘッドルーム不足で保留した精細化回数
}
```

---

## 5. フィクスチャ・検証・回帰ゲート・並列担当境界（I13, N2, N3, #14, #16）

### 5.1 決定論的フィクスチャ（`packages/core/test/fixtures/generate-phase1c-fixtures.mjs`）
1. **Streamed SOG マルチノード実データ**：フラット形式（`version` 省略版含む）および `hierarchical: true` 形式の複数葉・多段 LOD `lod-meta.json` + 実ロスレス WebP チャンク＋ `environment`。
2. **1,200 万スプラット合成 Streamed SOG ソース**：`(nodeId, level)` で決定論シード生成（WebP をバイパスしつつ、本番と全く同一の `render.worker` プランナ・`SubPageAllocator`・原子切替・エポック退職・LRU 退避・8 MiB アップロードスライシングを通過）。
3. **実 KTX2 テクスチャ付 GLB**：
   - **UASTC + Zstd KTX2**（Node 24 の `zlib.zstdCompressSync` で決定論生成：`512×512` 10 mip `0x80` グレー、`1024×1024` 11 mip ミップドロップ検証用、`256×256` RGBA フォールバック用、`512×512` `alphaMode: MASK` 切り抜き用）。
   - **ETC1S / BasisLZ KTX2**（固定プロベナンス＆SHA-256 記録済みの最小シードから GLB へ組込）。
   - 両種とも Vitest でベンダー済 `basis_transcoder`（`cTFRGBA32`）へ往復復号し、`0x80` 領域および `MASK` α を自動検証。

### 5.2 回帰ゲート（Phase 1B 基準 & Phase 0-C 累積基準）
- **Phase 0-C 4 条件（テクスチャなし・非ストリーミング `layers` 経路）**：
  - `frameTimeMs.p95 <= +3%`（vs 0-C）かつ `<= +2%`（vs 1B）
  - `passGpuMs.scene` p95 `<= max(+5%, +0.20 ms)`（vs 0-C）かつ `<= max(+2%, +0.10 ms)`（vs 1B）
  - `vram.byCategory['scene-texture'] <= 4 B`（共有ダミーのみ、Phase 1B と同一）
  - `vramPeakBytes`：Phase 1B と実質同一（`<= Phase 1B + 1 MiB`、かつ `<= Phase 0-C + 10 MiB`）
  - `bundleRecordCount` 安定、`uncapturedErrorCount === 0`、`rtAllocationDelta === 0`
- **Phase 1C 新規実証ゲート（`packages/core/test/browser/phase1c.mjs`、`smoke.mjs` 既定 `modes` へ登録）**：
  - Streamed SOG 12M 合成＆実 `lod-meta.json`：カメラ移動で `cutoversTotal > 0`、`streamingEvictionsTotal > 0`、`arenaReallocationCount` 増分 `=== 0`、祖先/子孫同時アクティブ `0` 件、退職スロットリーク `0` 件（静止後 `pendingRetirePages === 0`）、アイドル時 rAF 停止。
  - KTX2 / Basis Universal（`bc7-rgba-unorm`）：`512×512` UASTC+Zstd & ETC1S 直転送、`1024×1024` ミップドロップ、`256×256` RGBA フォールバック、`0x80` 画素一致、EDL `color.a === 0`、`MASK` ピッキング一致、`scene-texture` 圧縮アトラス 1/4 VRAM 確認、各アトラス初回起動時の `RenderBundle` 再記録 `=== 1`、`uncapturedErrorCount === 0`。

### 5.3 並列担当境界（厳格分離）
- **コーディネーター（事前確定）**：`packages/core/vendor/basis/` 配置＋Node 検証、`THIRD_PARTY_NOTICES.md` 更新（Apache-2.0 + BSD-3-Clause Zstd 全文）、`docs/phase-1c-contract.md` Rev.2 コミット。
- **Codex Sol（`gpt-6.2-sol`, `--effort high`）— `packages/core/**` のみ**：Pillar 1 + Pillar 2 + フィクスチャ + Vitest + `phase1c.mjs` / `smoke.mjs`。
- **Codex Luna（`gpt-6-luna`）— `apps/web/**` のみ**：`TelemetryHud.tsx`（`KTX2` デコーダ状態、圧縮テクスチャ形式＆層数、Streamed SOG 増分メトリクス）、`apps/web/public/THIRD_PARTY_NOTICES.md` 同期、本番 `vite build && vite preview` での全 3 WASM 配信確認（ASCII 安全 UTF-8 厳守）。
