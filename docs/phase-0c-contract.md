# Phase 0-C 設計仕様 & インターフェース契約（Rev.2 — Claude Opus 5.5 レビュー全 18 項目反映済み）

> 本ドキュメントは **Phase 0-C（点群 Octree・COPC 階層・EDL ＋ 3D モデル HLOD バッチ化・GLB / 3D Tiles 1.0・1.1 ＋ 3 種同時深度合成 ＋ Global Budget Manager LRU）** の確定仕様および `@webviewer/core` ↔ `apps/web` 契約です。
> Claude Opus 5.5 設計レビュー（Critical 4 / Important 12 / 確定チェックリスト 18 項目）をすべて反映済みであり、Codex Sol / Luna は本仕様に厳密準拠して並列実装します。
> 参照 OSS：Potree 2.0（ADD Octree・SSE・EDL）、Hobu `copc.js`（COPC 1.0 ヘッダ・VLR・32B 階層・HTTP Range）、NASA-AMMOS `3DTilesRendererJS`（3D Tiles 1.0 b3dm / 1.1・REPLACE 兄弟同時ロード・LRU）、Khronos glTF 2.0。

---

## 1. Phase 0-C のゴールと確定スコープ

### ゴール（実証すること）
1. **点群 ADD Octree ストリーミング ＋ Point Budget ＋ EDL**：
   - 決定論的シード固定の **仮想 1 億点（100,000,000 点）ADD Octree** を canvas 基準 SSE でトラバーサルし、同時描画数を `pointBudget` 内に制御する。
   - **COPC 1.0 基盤（スコープ確定 — Option B）**：Hobu COPC 1.0 の LAS 1.4 ヘッダ・COPC Info VLR（offset 375, `copc`, 160B）・EVLR 32B 階層（`pointCount == -1` 再帰サブページ含む）・HTTP Range Request（`206` 厳格判定）および差し替え可能な `LazChunkDecoder` インターフェースを実装・検証する（LAZ WASM `laz-perf` 本体の実データ点デコードはライセンス確認後に Phase 1 でプラグイン接続する）。
   - **EDL（Eye-Dome Lighting）**：Opaque Pass の `color.a` マスク（`mesh = 0.0`, `point = 1.0`）を使い、**点群画素のみ**に Reversed-Z 対数深度勾配シェーディングを適用する（メッシュ領域は無変化、EDL ON/OFF で RT 再確保 0 回）。
2. **3D モデル HLOD バッチ化（GLB / 3D Tiles 1.0 b3dm・1.1）**：
   - 決定論的シード固定の **仮想 5 万パーツ街区 REPLACE HLOD** および単体 **GLB** / **3D Tiles (`tileset.json` + `b3dm` / `.glb`)** をページ分割メッシュ Arena ＋ `GPURenderBundle`（`drawIndexedIndirect`）で描画し、ドローコール数を **< 300** に抑制する。
   - 安定 `globalFeatureId` ＋ `FeatureState` StorageBuffer（8B/件）による個別ハイライトを実証する。
3. **3 種同時深度合成（`integrated`）＋ Global Budget Manager（サブツリー LRU）**：
   - `integrated` シーンで **仮想 1 億点 Octree ＋ 5 万パーツ街区 HLOD ＋ 3DGS** を同一 Reversed-Z `depth32float` 空間に同時描画し、`?limits=default` で `uncapturederror = 0`、連続オービット中に論理占有率が安定し LRU 追い出し（`> 0`）が正しく機能することを実証する。

---

## 2. 8 パス統合パイプライン & EDL 厳密仕様（I4 / N5 / N6）

| # | パス名 | ターゲット / 深度 | 役割 |
|---|---|---|---|
| 1 | `scene` | `colorA` (`rgba8unorm`, clear) + `depth32float` (Reversed-Z clear 0.0, write ON) | 3D モデル（`color.a = 0.0`）＋ 点群（`color.a = 1.0`）不透明描画 |
| 2 | `edl` | `colorB` (`rgba8unorm`) ← `colorA` + `depth32float` 参照（EDL OFF 時は未実行・`gpuMs: null`） | 点群画素（`colorA.a > 0.5`）のみ EDL 適用、メッシュ画素はそのまま通過 |
| 3 | `splatOrder` | Compute | 3DGS cull / scan / compact |
| 4 | `splatSort` | Compute | 3DGS Reduce-then-scan LSD GPU Radix Sort |
| 5 | `splatProject` | Compute | 3DGS 24B 投影・SH |
| 6 | `splatRaster` | `currentColorView` (`loadOp: 'load'`) + `depthReadOnly: true` | 3DGS premultiplied over 合成 |
| 7 | `upscale` | Swapchain ← `currentColorView` | 内部解像度 → Swapchain アップスケール |
| 8 | `overlay` | Swapchain | ネイティブ解像度オーバーレイ |

- **EDL ピンポン事前確保（I4 / N5）**：`ensureTargets()` で `colorA`, `colorB`, `depth` の 3 テクスチャを **1 セットとして同時確保**する（`rtAllocationCount` は 1 リサイズ = +1 カウント。EDL ON/OFF・スケール変更時は再確保 **0 回**）。`splatRaster` と `upscale` は A/B それぞれのバインドグループを事前作成し、`FrameContext.currentColorView`（EDL ON=`colorB` / OFF=`colorA`）で切り替える。
- **EDL 数学式（Reversed-Z / Potree 2.0 準拠）**：
  - 線形距離 `L = near / d` より `log2(L_c) - log2(L_n) = log2(d_n / d_c)`。
  - 中心画素 `c` が `colorA.a <= 0.5` または `d_c <= 0.0` の場合は無加工パススルー。
  - 8 近傍を半径 `r = edlRadiusPx * activeScale`（内部 px、境界クランプ）でサンプリング（近傍はメッシュ画素も含め遮蔽手掛かりとする）。背景 `d_n <= 0.0` の近傍は寄与 `0.0`。
  - `response = (Σ_{n=0..7} max(0.0, log2(max(d_n, 1e-7) / d_c))) / 8.0`
  - `shade = exp(-response * 300.0 * edlStrength)` → 出力 `vec4(colorA.rgb * shade, colorA.a)`。
- **`TimestampRing` 拡張**：8 パス（16 クエリ × 3 リング）＋ 実行パスマスク（EDL OFF 時は `edl` を未書き込み＆`gpuMs: null`、`gpuTotalMs` は実行パス合計）。

---

## 3. 低レイヤ基盤設計（C1 / C3 / C4 / I1 / I2 / I3 / I10）

### 3.1 Residency 不変条件 & サブツリー LRU（C1 / I2 / I3 / `src/budget/globalBudgetManager.ts`）
- **Residency 不変条件**：
  - **ADD（点群 Octree）**：常駐・表示中ノードの **すべての祖先ノードは常に常駐＆描画対象**。
  - **REPLACE（3D Tiles HLOD）**：親ノードは **すべての子ノードがロード完了（ready）になるまで解放禁止＆描画継続**（兄弟同時ロード）。全子 ready で置換描画。
- **追い出し規則（サブツリー意識 LRU）**：
  - 追い出し候補は **「常駐する子孫を持たない葉ノード」** かつ **「最後に表示されてから `>= 1.0 秒` かつ `>= 30 フレーム` 経過」** かつ **「`SSE < 0.75 * threshold`（ヒステリシス）」** のノードに限る（ルート `lodLevel === 0` は常時保護）。
  - 評価優先順：`lastVisibleFrame` 昇順 → `sse` 昇順 → `lodLevel` 降順（深い葉から解放し、全子が消えた親を次候補化）。
  - 物理 Arena と論理占有の **二層会計**：物理 Arena 容量（事前一括確保・ストリーミング中 grow 禁止）とは別に、種別ごとの論理占有率（使用ページ数 / 総ページ数）を監視し、**`highWatermark = 0.90` 超過時に `lowWatermark = 0.75` まで追い出す**。
- **参照世代（generation）による論理解放（I2）**：
  - 点群（毎フレーム直接 draw）のページはフレーム終了後に即時フリーリスト返却可。
  - メッシュのページ／`ChunkTable` スロット解放時は、参照元の `GPURenderBundle` と間接引数を同一フレーム内で無効化・再構築してからフリーリストへ戻す。
  - 3DGS は従来通り次ソート完了エポックまで遅延。
- **ロード制御（I3 / I10）**：
  - 同時ロード上限 `6`、ロード中ノードが不要化・追い出し対象になったら `AbortController` で中断。
  - **専用デコード Worker プール（2 本、`MessageChannel` + `Transferable`、メインスレッド生成でネスト Worker 回避）** で仮想生成・GLB/b3dm/COPC パースを実行。
  - 優先度（SSE 降順）アップロードキューを **8 MB / フレーム** でスライス（8MB 超の単一タイルは複数フレームへ分割書き込みし、全書き込み完了まで `resident` にしない）。

### 3.2 `ChunkTableManager`（C4 / `src/gpu/chunkTableManager.ts`）
- 容量：**`16,384` スロット × 48B = 768 KiB**（`StorageBuffer`、フリーリスト管理、`GpuResourceTracker` カテゴリ `'chunk-table'`）。
- スロットはノード／タイル常駐中は固定。毎フレーム CPU（`f64`）で **「常駐かつ視錐台内」のスロットのみ** `cameraRelative`（`f32` 3×4）を計算し `writeBuffer` する。
- **シェーダへのスロット受け渡し**：
  - **点群**：直接 `draw(6 * count, 1, 6 * basePoint, chunkSlot)` により `instance_index` で受け取る（コア WebGPU）。
  - **メッシュ**：頂点属性 `chunkSlot`（u32 の下位 16bit）へ焼き込む（`drawIndexedIndirect` の `firstInstance = 0` 固定、`indirect-first-instance` 非依存）。
  - **3DGS**：0-C では既存の独立 `ChunkTable` を維持（将来統合可）。

### 3.3 メッシュ Arena（ページ分割サブメッシュ・C3 / `src/mesh/meshArena.ts`）
- Arena に `usage` 引数を一般化：
  - Vertex Arena：`GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST`
  - Index Arena：`GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST`
  - Indirect Arena：`GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST`
- **ページ分割サブメッシュ**：
  - 1 メッシュページ = 最大 **`8,192` 頂点**（28B/頂点 = 229 KB）および **`24,576` インデックス**（`u32` 4B = 98 KB）。ロード時にタイル/GLB をページ単位サブメッシュへ分割し（64MB 頂点 Arena で約 280 ページ収容し、街区 HLOD 全葉・実タイルセットを余裕で常駐可能）、インデックスはページ内 `baseVertex` を加算済みの Arena 絶対インデックス（または `baseVertex` を間接引数に設定）とする。
  - **頂点レイアウト（28B/頂点、4B アライン）**：
    - `[0..12)` `pos: vec3<f32>`
    - `[12..16)` `normalOct: u32`（octahedral `snorm16 × 2` パック）
    - `[16..20)` `color: u32`（`rgba8unorm`）
    - `[20..24)` `featureId: u32`（安定 `globalFeatureId`）
    - `[24..28)` `chunkSlot: u32`（下位 16bit = `ChunkTableManager` スロット番号）
- **ストリーミング中 grow 禁止**：シーン開始時に `vramBudgetMb` から計算した固定容量を一括確保し、`vramBudgetMb` 変更時のみ再確保する（再確保回数は `arenaReallocationCount` として `rtAllocationCount` とは別計上）。

### 3.4 `GPURenderBundle` & `FeatureState`（I7 / I8）
- **`GPURenderBundle` 方針（I7）**：
  - 常駐メッシュバッチごとに `drawIndexedIndirect(indirectBuf, batchIdx * 20)`（`firstInstance = 0`）を 1 回ずつ記録。
  - 毎フレーム CPU がカリング結果に応じて間接引数の `instanceCount`（可視=`1` / 不可視=`0`）だけを `writeBuffer` で更新するため、**オービット中のバンドル再記録は 0 回**！
  - 再記録条件：常駐メッシュ集合変化、Arena / ChunkTable / FeatureState バッファ差し替え、パイプライン変更、デバイスロスト時のみ。
  - バンドル記述子は `colorFormats: ['rgba8unorm']`, `depthStencilFormat: 'depth32float'`, `sampleCount: 1` で Opaque Pass と完全一致させる。
- **`FeatureState`（I8）**：
  - `globalFeatureId` は `(tileUriHash, localBatchId)` テーブルで安定割り当て（LRU 再ロードでも同一 ID）。
  - レイアウト：**8B/件**（`tint: u32` `rgba8unorm` ＋ `flags: u32` [bit0=hidden, bit1=highlighted]）、初期 65,536 件（512 KB、超過時拡張可）。`setFeatureHighlight(globalFeatureId | null)` でハイライト切替。

---

## 4. 点群 12B パッキング・SSE・COPC・3D Tiles/GLB 詳細（I1 / I5 / I6 / I9）

### 4.1 点群 12B/点レイアウト（I1 — `vec2<u32>` 構造体パディング回避）
WGSL では **`array<u32>`（1 点 = 3 語 = 12 バイト厳密）** で読み込み、頂点プリング（`vertex_index / 6`, `vertex_index % 6`）でクアッド描画（最小 1 内部 px、`color.a = 1.0` 出力）。

| 語 | ビット配置 | 内容 |
|---|---|---|
| `word0` | `x \| (y << 16)` | ノード AABB 基準 `u16` 量子化 X, Y |
| `word1` | `z \| (class << 16) \| (flags << 24)` | ノード AABB 基準 `u16` 量子化 Z ＋ LAS 分類 8bit ＋ フラグ 8bit |
| `word2` | `rgba8` | 色（LAS 色はファイル内最大値 `<= 255` なら 8bit、それ以外は `>> 8` で 16bit→8bit 変換） |

- 逆量子化は `ChunkTable` アフィン変換（`linear = diag(aabbSize / 65535)`, `translation = aabbMin`、COPC の z-up は `viewerFromZUp` 線形変換を合成）で吸収。1 ページ = **`8,192` 点 × 12B = 98,304B**（256B アライン、96MB Arena で 1,024 ページ = 838 万点を高充填率 ≥ 50% で常駐可能）。

### 4.2 SSE 基準（I5 — canvas 高さ基準・閾値分離）
- 距離はバウンディング球表面まで `dist = max(distance(camPos, center) - radius, near)`。
- **canvas（静止時）高さ** `canvasHeight` で計算（動的内部スケールで LOD がばたつかない）：
  - 点群：`SSE = (nodeSpacing / dist) * (canvasHeight / (2 * tan(fovY / 2)))`、閾値 **`pointSsePx`**（既定 `2.0`）。COPC spacing = `rootSpacing / 2^depth`。
  - 3D Tiles：`SSE = (geometricError / dist) * (canvasHeight / (2 * tan(fovY / 2)))`、閾値 **`tileSsePx`**（既定 `16.0`）。
- 仮想 1 億点 Octree（N1）：2.5D 地形＋建造物分布（深さ 0〜7、総点数 100,000,000 点、各レベルは `spacing / 2^d` 間隔で祖先と重複しない決定論的 ADD 生成）。

### 4.3 COPC 1.0 階層 & HTTP Range（I9 / `src/pointcloud/copcLoader.ts`）
- LAS 1.4 ヘッダ（375B）＋ offset 375 の COPC Info VLR（user_id `'copc'`, recordId `1`, 160B: `center`, `halfsize`, `spacing`, `root_hier_offset`, `root_hier_size`）。
- 階層エントリ 32B（`d,x,y,z: i32×4`, `offset: u64`, `byteSize: i32`, `pointCount: i32`）：`pointCount == -1` は下位階層サブページを再帰取得、`0` は空ノード。ノード AABB は COPC キューブ（`center ± halfsize / 2^d`）から計算。座標スケール/オフセットは `f64`。点フォーマット 6/7/8（色 7/8）。WKT CRS VLR はメタデータ記録のみ（0-C はローカル扱い）。
- HTTP Range Request：ステータス **`206`** 以外（`200` 全体返却含む）は即中断し `onAssetLoad` へ `code: 'network'` を通知。CORS/COEP エラーも `'network'` で通知。ローカル `Blob` / 静的テスト配信でも同一パーサで検証可能。

### 4.4 3D Tiles 1.0/1.1 & GLB パーサー（I6 / C-2 訂正済み / `src/mesh/`）
- **変換合成順（3D Tiles 1.0/1.1 仕様厳守・y-up ビューア整合）**：
  - ビューアのワールド座標は **y-up（RUB）**。z-up（ENU / LAS）からの変換を `viewerFromZUp`（X 軸 −90°、`(x,y,z) → (x,z,-y)`）とする。
  - 合成順：**`content.transform = viewerFromZUp × anchor × tileWorld × T(RTC_CENTER) × yUpToZUp × gltfNode`**（`RTC_CENTER` は z-up/ECEF 空間の値のため `yUpToZUp` の外側に掛ける。非 ECEF ローカルタイルセットでは `viewerFromZUp × yUpToZUp = I` となり glTF が正立する）。タイルの境界球中心にも `viewerFromZUp` を適用する。
  - ECEF タイルセットはルート境界中心に GeoAnchor（ENU）を自動設定し `anchor = ENU_from_ECEF` を合成。`boundingVolume.region`（ラジアン）は測地座標→ECEF 球へ変換。
- **b3dm**：28B ヘッダ、旧形式（20B/batchLength）検出、内包 GLB の 8B パディング対応。
- **glTF 2.0 アクセサ**：`byteStride`、正規化整数、`KHR_mesh_quantization`、`u8`→`u32` インデックス変換、`mode` 5/6（strip/fan）→三角形リスト展開、`NORMAL` 欠落時は平面法線生成。`_BATCHID` / `EXT_mesh_features` 読込。
- **明示的未対応エラー（`'unsupported_format'`）**：`implicitTiling`、外部入れ子 `tileset.json`（Phase 1）、`pnts`/`i3dm`/`cmpt`、Draco/Meshopt/KTX2、sparse アクセサ。**テクスチャは 0-C スコープ外**（`baseColorFactor` + `COLOR_0` のみ描画）。

---

## 5. `integrated` シーン VRAM 内訳・プリセット・Go/No-Go（I11）

### VRAM 事前確保内訳（既定 `vramBudgetMb = 512`、canvas 1920×1200、内部 0.75x、`?limits=default` 対応）
| 項目 | 物理容量目安 |
|---|---:|
| 点群 Arena（12B/点、800 万点キャパ = 予算 2M の 4 倍キャッシュ余裕） | 96 MB |
| メッシュ頂点 Arena（28B/頂点） | 64 MB |
| メッシュインデックス Arena（4B/idx） | 32 MB |
| 3DGS Arena（A+B 1M 時 32MB / 0.5M 時 16MB） | 32 MB |
| 3DGS 作業バッファ（keys / refs / projected / hist / cpuRefs） | 50 MB |
| RT（`colorA` + `colorB` + `depth32float`） | 28 MB |
| Swapchain 推定（×3） | 28 MB |
| `ChunkTable` (768KB) + `FeatureState` (512KB) + Indirect / その他 | 3 MB |
| **合計** | **約 333 MB ≤ 512 MB** |

### `integrated` プリセット予算（0-B 実測反映）
- **`performance`（iGPU 60fps 狙い）**：点群 `750,000` ＋ 3DGS `250,000`（30Hz 間引き）＋ 街区 HLOD `< 300 draws` @ `0.5x`
- **`balanced`（iGPU 30fps Go ライン基準）**：点群 `1,000,000` ＋ 3DGS `500,000`（30Hz 間引き）＋ 街区 HLOD `< 300 draws` @ `0.75x`
- **`quality`（dGPU 基準）**：点群 `2,500,000` ＋ 3DGS `1,000,000` ＋ 街区 HLOD `< 300 draws` @ `1.0x`

### Go/No-Go 検証基準
- `?limits=default` で `integrated` シーンが `uncapturederror = 0`、RT 再確保 `0`、描画点数 ≤ `pointBudget`、`meshDrawCalls < 300`
- 連続オービット走行（smoke は 10〜20 秒＋レポート耐久テストは 2 分以上）で、論理占有率が上限付近（75〜90%）で安定し、`lruEvictionsTotal > 0`（単調増加なし）

---

## 6. `@webviewer/core` ↔ `apps/web` 追加契約（I12）

```ts
export type SceneMode =
  | 'boxes' | 'points' | 'jitter' | 'zfight'
  | 'splats' | 'splats_occluded'
  | 'point_octree' | 'city_hlod' | 'integrated';

export type AssetLoadErrorCode =
  | 'too_large' | 'unsupported_format' | 'bad_header' | 'truncated' | 'network';

export interface ViewerSettings {
  // 既存フィールド維持（splatCount を 3DGS 同時描画予算として統合利用） +
  edlEnabled: boolean;            // default true
  edlStrength: number;            // 0.0 .. 3.0 (default 1.0)
  edlRadiusPx: number;            // 0.5 .. 4.0 (default 1.5)
  vramBudgetMb: number;           // 256 .. 1024 (default 512)
  pointBudget: number;            // 500_000 .. 3_000_000 (default 1_000_000)
  pointSsePx: number;             // 0.5 .. 8.0 (default 2.0)
  tileSsePx: number;              // 4.0 .. 64.0 (default 16.0)
}

export interface PassTimingMs {
  name: 'scene' | 'edl' | 'splatOrder' | 'splatSort' | 'splatProject' | 'splatRaster' | 'upscale' | 'overlay';
  gpuMs: number | null;
}

export interface BudgetTelemetry {
  physicalBytes: number;
  vramBudgetBytes: number;
  pointOccupancyRatio: number;    // 0 .. 1
  meshOccupancyRatio: number;     // 0 .. 1
  residentPointNodes: number;
  renderedPoints: number;
  pointDatasetTotal: number;
  residentMeshTiles: number;
  renderedMeshParts: number;
  meshDrawCalls: number;
  loadQueueLength: number;
  lruEvictionsTotal: number;
  lruEvictionsPerSec: number;
  uploadBytesThisFrame: number;
  bundleRecordCount: number;
  bundleReuseRatio: number;
  chunkTableUsed: number;
  chunkTableCapacity: number;
  arenaReallocationCount: number;
}

export interface FrameTelemetry {
  // 既存フィールド維持 +
  budget: BudgetTelemetry | null;
}

export interface BenchmarkConfig {
  // 既存フィールド維持 +
  edlEnabled?: boolean;
  vramBudgetMb?: number;
  pointBudget?: number;
  pointSsePx?: number;
  tileSsePx?: number;
}

export interface BenchmarkResult {
  // 既存フィールド維持 +
  budget?: {
    pointOccupancyP50: number;
    pointOccupancyMax: number;
    meshOccupancyP50: number;
    meshOccupancyMax: number;
    renderedPointsMax: number;
    meshDrawCallsMax: number;
    lruEvictionsTotal: number;
    bundleRecordCount: number;
    bundleReuseRatio: number;
    arenaReallocationCount: number;
  };
}

export type ViewerCommand =
  // 既存コマンド維持 +
  | { type: 'loadGlbFile'; name: string; file: Blob }
  | { type: 'loadCopcUrl'; url: string }
  | { type: 'loadTilesetUrl'; url: string }
  | { type: 'clearLoadedSceneAssets' }
  | { type: 'setFeatureHighlight'; featureId: number | null };
```

- URL パラメータ追加：`?scene=point_octree|city_hlod|integrated&edl=true|false&edlStrength=1&edlRadius=1.5&vramBudget=512&pointBudget=1e6&pointSse=2&tileSse=16`。

---

## 7. テスト分担 & 並列担当境界（チェックリスト 18 準拠）

### 並列担当
- **Codex Sol (`gpt-6.2-sol`, `high`) — `packages/core/**` 専用**：
  - `ChunkTableManager`, `GlobalBudgetManager`（ADD/REPLACE 不変条件・サブツリー LRU・二層会計・参照世代解放）, 汎用 `usage` 付き Arena & ページ分割メッシュ Arena, 専用デコード Worker プール（`decode.worker.ts` + `MessageChannel` + 8MB/frame 優先度アップロード分割）, 点群 12B パッキング + 仮想 1 億点 ADD Octree + COPC 1.0 パーサ/HTTP Range, EDL シェーダ（ピンポン `colorA/colorB`）, GLB + 3D Tiles 1.0/1.1 パーサ + 仮想 5 万パーツ街区 REPLACE HLOD + `GPURenderBundle` (`drawIndexedIndirect`) + `FeatureState`, 8 パス `TimestampRing`, `integrated` シーン, Vitest 単体テスト + `smoke.mjs` 拡張。
- **Codex Luna (`gpt-6-luna`) — `apps/web/**` 専用**：
  - シーン選択追加（`point_octree`, `city_hlod`, `integrated`）、EDL ON/OFF・強度・半径・VRAM 予算・Point Budget・Point/Tile SSE コントロール、Feature Highlight 入力テスト、`.glb` D&D・COPC/Tileset URL 入力欄、8 パス HUD（`EDL pass` 追加）＋ `Budget & Streaming` セクション（物理/論理占有率・常駐ノード・ドロー数・LRU 追い出し/s・キュー長・バンドル再利用率・ChunkTable 占有）、URL パラメータ拡張。

### テスト分担
- **Vitest（`packages/core/test/`）**：
  - COPC ヘッダ / Info VLR / 32B 階層（`pointCount == -1` サブページ含む）フィクスチャテスト
  - 点群 12B パッキング＆アフィン逆量子化・LAS 8/16bit 色判定
  - canvas 基準 SSE 計算（点群・タイル）
  - ADD（祖先常駐 0 欠落）& REPLACE（兄弟全 ready 置換）トラバーサル・サブツリー LRU・ヒステリシス・水位テスト
  - `b3dm`（28B/20B 旧形式）・glTF アクセサ（stride / u8 idx / strip / 法線生成）・変換合成順・安定 `globalFeatureId`
  - `GPURenderBundle` 無効化規則・8MB/frame アップロード分割テスト
  - `mergeSettings` 新フィールド検証
- **実ブラウザスモーク（`packages/core/test/browser/smoke.mjs`）**：
  - EDL 画素検証（メッシュ画素は EDL ON/OFF で変化ゼロ、点群画素は変化あり）、EDL 切替で RT 再確保 0 回
  - `integrated` シーンを `?limits=default` で実行：`uncapturederror = 0`, `meshDrawCalls < 300`, `renderedPoints <= pointBudget`
  - 連続オービットで論理占有率安定＆`lruEvictionsTotal > 0`
  - ローカル配信 COPC フィクスチャの HTTP Range `206` 読み込み検証
  - `device.lost` 復帰時に点群・メッシュ・3DGS の 3 種とも再構築されること
