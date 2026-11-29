# Phase 0-B 設計仕様 & インターフェース契約（Rev.2 — Claude Opus 5.5 レビュー全 18 項目反映済み）

> 本ドキュメントは **Phase 0-B（3DGS 前処理コンピュート ＋ Reduce-then-scan LSD GPU Radix Sort ＋ Early-Z ラスタライズ ＋ CPU 専用 Worker ソート比較 ＋ PLY/SPZ ローダ）** の確定仕様および `@webviewer/core` ↔ `apps/web` 契約です。
> Claude Opus 5.5 設計レビュー（Critical 4 / Important 11 / 確定チェックリスト 18 項目）をすべて反映済みであり、Codex Sol / Luna は本仕様に厳密準拠して並列実装します。

---

## 1. スコープと上限値（WebGPU 既定 limits 厳守）

### 実装範囲
1. **ADR-0001 準拠の Arena / Page / Chunk アロケータ**（0-B は **1 ストリーム = 1 Arena** に固定、必要ページ数ベースで動的確保・拡張、フリーリスト論理解放＋エポック遅延解放）
2. **ADR-0002 準拠の 32B/splat SoA パッキング**（Stream A 16B + Stream B 16B + 任意 Stream C SH3 48B、`array<vec4<u32>>` + `bitcast` + `unpack2x16float`、`shader-f16` 非依存）
3. **永続 `sortedRefs` 方式による 3DGS パイプライン**（`cullCount → scan → compact → radixSort → sortedRefs` ＋ 毎フレーム `splatProject → splatRaster`）
4. **専用 CPU ソート Worker（`MessageChannel` + `SharedArrayBuffer`）比較ベースライン**（GPU と同一の `sortedRefs` → `splatProject → splatRaster` 経路を共有）
5. **不透明メッシュ＋3DGS 深度合成（`splats_occluded`）** ＋ **`.ply` / `.spz` ローダ**（`Blob` 転送・描画ループ外パース・`onAssetLoad` 通知）

### ハード上限と既定 limits メモリ表（`?limits=default`: `maxStorageBufferBindingSize = 128 MiB`, `maxStorageBuffersPerShaderStage = 8`）
- **Page サイズ**：`65,536` 要素/ページ（256B アライン）
- **2 段 scan 上限**：`2,048 × 2,048 = 4,194,304` 要素（超過時は assert で停止）
- **既定 limits での 1 Arena 上限**：
  - Stream A / B（16B/件）：`128 MiB / 16B = 8,388,608` 件（128 ページ）
  - Stream C（SH3・48B/件）：`floor(128 MiB / (65,536 × 48B)) = 42 ページ = 2,752,512 件`（**既定 limits での SH3 上限**。超過時は SH0 へ自動格下げし `actualShDegree: 0` をテレメトリへ通知）
- **250 万スプラット時のメモリ見積もり（39 ページ = 2,555,904 スロット）**：
  - Stream A: `40.9 MB` / Stream B: `40.9 MB` / Stream C（SH3 時のみ）: `122.7 MB`
  - 作業バッファ（`keysA/B` 20MB、`refsA/B` 20MB、`projectedOut` 61.3MB、`visBitmask` 0.3MB、`hist/scan` < 4MB）≒ `105 MB`
  - **合計**：SH0 時 **~187 MB** / SH3 時 **~310 MB**（いずれも 1 バインディング ≤ 128 MiB、VRAM 予算 512MB 以内）
- **Arena 確保規則**：最初から最大 128〜256MB を丸確保せず、必要ページ数 × ページサイズで確保し、上限を `min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize, 256 MiB)` とする。

---

## 2. パイプライン別バインディング表（全ステージ Storage ≤ 8・Uniform ≤ 12 保証）

- 共通 Uniform（`group(0)`）の定型配置：
  - `uFrame`（カメラ回転行列・投影・内部解像度・near 等）
  - `uSplat`（`pageCount`, `totalSlots`, `keyBits`, `keyL0`, `keyL1`, `guardbandScale`, `maxRadiusPx`, `radixShift`, `activeCount` 等）
  - `uPageTable`（`array<vec4<u32>, 4096>` = 64 KiB 以内：`{ arenaIdx, baseElementOffset, elementCount, chunkId }`）
  - `uActivePages`（`array<vec4<u32>, 1024>` = 16 KiB：有効 `pageSlot` 配列）
- `controlAndStats` バッファ（単一 `array<atomic<u32>>`、固定オフセット）：
  - `[0..2]`: `dispatchWorkgroupsIndirect` 用 `(x, y, z)`（Radix Sort / Project 共用、または別オフセット `[0..2]` Radix、`[4..6]` Project）
  - `[8..11]`: `drawIndirect` 用 `(vertexCount=4, instanceCount=sortedCount, firstVertex=0, firstInstance=0)`
  - `[12]`: `visibleCount` / `[13]`: `culledCount` / `[14]`: `quadArea16Px`（面積を 16 px² 単位で集計して u32 オーバーフロー防止） / `[15]`: `sortedCount`

| パイプライン | エントリ | Storage Buffers（本数 / 上限 8） | Uniform Buffers（本数 / 上限 12） |
|---|---|---|---|
| `splatCullCount` | `csCullCount` | **5/8**: `streamA(r)`, `streamB(r)`, `chunkTable(r)`, `visBitmask(rw)`, `blockCounts(rw)` | **4/12**: `uFrame`, `uSplat`, `uPageTable`, `uActivePages` |
| `splatScanBlocks` | `csScanBlocks` / `csScanSuper` / `csAddSuper` | **4/8**: `blockCounts(r)`, `blockOffsets(rw)`, `superSums(rw)`, `controlAndStats(rw)` | **1/12**: `uSplat` |
| `splatCompact` | `csCompact` | **7/8**: `streamA(r)`, `chunkTable(r)`, `visBitmask(r)`, `blockOffsets(r)`, `controlAndStats(rw)`, `keysA(rw)`, `refsA(rw)` | **4/12**: `uFrame`, `uSplat`, `uPageTable`, `uActivePages` |
| `radixHistogram` | `csHistogram` | **3/8**: `keysIn(r)`, `hist(rw)`, `controlAndStats(r)` | **1/12**: `uSplat` |
| `radixScanHist` | `csScanHist` / `csScanHistSuper` / `csAddHistSuper` | **3/8**: `hist(rw)`, `histSuper(rw)`, `controlAndStats(r)` | **1/12**: `uSplat` |
| `radixScatter` | `csScatter` | **6/8**: `keysIn(r)`, `refsIn(r)`, `hist(r)`, `keysOut(rw)`, `refsOut(rw)`, `controlAndStats(r)` | **1/12**: `uSplat` |
| `splatProject` (SH0) | `csProjectSh0` | **6/8**: `streamA(r)`, `streamB(r)`, `chunkTable(r)`, `sortedRefs(r)`, `projectedOut(rw)`, `controlAndStats(rw)` | **3/12**: `uFrame`, `uSplat`, `uPageTable` |
| `splatProject` (SH3) | `csProjectSh3` | **7/8**: 上記 6 本 ＋ `streamC(r)`（※SH0 エントリは `streamC` を静的に参照しない） | **3/12**: `uFrame`, `uSplat`, `uPageTable` |
| `splatRaster` | `vsSplat` / `fsSplat` | **1/8**: `projectedOut(r)` | **1/12**: `uFrame` |

---

## 3. 永続 `sortedRefs` 方式・ソート間引き・Radix Sort 詳細仕様

### 3.1 パス実行順と間引き整合性（C1）
- **ソートするフレーム（GPU モード）**：
  1. `splatPrepass`（1 compute pass）：`splatCullCount`（2D: `x = page内256ブロック`, `y = activePageIdx`）→ `splatScanBlocks` → `splatCompact`（`keysA`, `refsA` へ出力、`globalRef = (pageSlot << 16) | localIdx`、順序はページ順→要素順で決定的）
  2. `splatSort`（1 compute pass）：8bit LSD Radix Sort を `keyBits / 8` 回（16bit=2, 24bit=3, 32bit=4）実行。
     - **ping-pong 出力規則**：`16bit → refsA`、`24bit → refsB`、`32bit → refsA`。完了後 `activeSortedRefs` にそのバッファを記録。
  3. `splatProject`（`splatPrepass` または独立 compute pass、下記タイムスタンプ規約参照）：`activeSortedRefs` の順に毎フレーム現在カメラで投影し `projectedOut[i]`（24B）を連続出力。画面外・不可視は退化クアッド（軸長 0）として書き出し、`quadArea16Px` と可視/カリング件数を集計。
  4. `splatRaster`：別レンダーパスで `projectedOut` を連続アクセス描画。
- **ソートを間引くフレーム（`sortThrottleHz > 0` かつ `interacting` または `simulateInteraction` 中）**：
  - `splatCullCount / scan / compact / radixSort` を **一切実行しない**（`refsA`/`refsB` を上書きしない）。
  - 前回確定済みの `activeSortedRefs` と `sortedCount` を使って **`splatProject → splatRaster` のみ実行**する（投影は常に現在カメラで行うためズレ・浮きゼロ）。
  - 間引き有効時の `splatCullCount` は **ガードバンド係数 `1.2`（FOV 1.2 倍）** で広めに可視抽出し、画面端での新規スプラット欠けを抑える。
- **強制ソート条件**：Page 常駐集合の変化、シーン/設定/データ変更、デバイス復帰、`settling` 遷移時は間引きを無視して必ずソートを実行する。
- **Page 解放のエポック遅延**：解放マークされた Page は「次のソート完了（新 `activeSortedRefs` 確定）」までフリーリストへ戻さない。

### 3.2 Reduce-then-scan 8bit LSD GPU Radix Sort（C4）
- **禁止**：Onesweep / decoupled look-back / scatter 内の `atomicAdd` によるスロット確保（LSD 安定性を破壊するため厳禁）。
- **タイル**：`256 threads × 1 key`（workgroup storage ≤ 8KB：keys 1KB + vals 1KB + 1bit split scan 1KB + local hist 1KB ≒ 4KB）。
- **安定ランク計算**：各 workgroup 内で **1bit split（256 要素の 1bit 排他 prefix-sum）を 8 回**繰り返すことで、8bit 桁ごとの安定なローカル順位とローカルオフセットを完全に決定的に算出する。
- **ヒストグラム配置**：`hist[digit * numBlocks + blockIdx]`（**digit-major**）。1 回の 2 段排他 scan（タイル 2,048、上限 `4,194,304` 要素）で全バケットのグローバルオフセットを得る。
- **Indirect クランプ & 2D 分割**：indirect 引数生成シェーダは `x <= 65,535` にクランプし、超過分は `y = ceil(totalGroups / 65535)` へ 2D 分割する（シェーダ内で `blockIdx = wgId.y * 65535 + wgId.x`、範囲外早期 return）。
- **全 dispatch を 1 つの `GPUComputePassEncoder` にまとめ**、`timestampWrites` はその前後のみに付与する。

### 3.3 ソートキー写像（I3）
- カメラ二乗距離 `d2 = max(dot(p_cam, p_cam), 1e-12)` を使用：
  - `key = ((1u << b) - 1u) - u32(round(clamp((log2(d2) - L0) / max(L1 - L0, 1e-6), 0.0, 1.0) * f32((1u << b) - 1u)))`
  - 遠いほど小さい値（昇順ソート＝back-to-front）。`b ∈ {16, 24, 32}`（32bit 時は `0xffffffffu` マスク）。
  - `L0 = log2(max(near * near, 1e-6))`、`L1 = log2(max(farBoundSq, near * near * 4.0))` を毎フレーム CPU がシーン AABB から算出して `uSplat` で渡す。
  - 同値キーの順序はコンパクション順（ページ順→要素順）で完全安定。

---

## 4. 3DGS 数学・24B `ProjectedSplat`・SH・ラスタ仕様

### 4.1 `ProjectedSplat` 24 バイト配置（I1 — TS/WGSL 一致テスト必須）
WGSL では `array<u32>`（6 語 = 24B ストライド）として読み書きし、`bitcast` と `unpack2x16float`（コア機能）で展開する。

| オフセット | 型 / パック | 内容・単位 |
|---|---|---|
| `[0..4)` | `f32` | `centerNdcX`（NDC `[-1, 1]`） |
| `[4..8)` | `f32` | `centerNdcY`（NDC `[-1, 1]`） |
| `[8..12)` | `f32` | `depth`（Reversed-Z NDC `[0, 1]`） |
| `[12..16)` | `pack2x16float` | 主軸ベクトル `(majorAxisPx.x, majorAxisPx.y)`（内部解像度 px、半径 `r_major` を乗算済み） |
| `[16..20)` | `pack2x16float` | `x = minorRadiusPx`（内部 px、副軸半径 `r_minor`、副軸方向は主軸の直交単位ベクトル `(-ny, nx)`）、`y = 0.0`（予約） |
| `[20..24)` | `u32` (`rgba8unorm`) | Straight RGB + α（`α <= 0.99` クランプ済み） |

- 不可視スプラットは `majorAxisPx = (0, 0), minorRadiusPx = 0` の退化クアッドとして出力。

### 4.2 投影数学 & フラグメント式（I2）
- **変換行列**：`W = viewRot * chunkLinear`（ChunkTable 3×3 アフィン全体を使用、スケール・反転含む）。3D 共分散は `Σ_cam = W * (R * S * Sᵀ * Rᵀ) * Wᵀ`。
- **Near カリング**：ビュー空間 `z_view = -p_cam.z`（カメラ前方正）に対し `z_view <= near` なら即カリング。
- **ヤコビアン `J`**：内部解像度の px 焦点距離 `fx, fy` を使用。`tx = clamp(p_cam.x / z_view, -1.3 * tanHalfFovX, 1.3 * tanHalfFovX)`、`ty = clamp(p_cam.y / z_view, -1.3 * tanHalfFovY, 1.3 * tanHalfFovY)`。
- **2D 共分散＋低域フィルタ**：`Σ_2d = J * Σ_cam * Jᵀ` の対角に `+0.3`（内部 px²）を加算。SPZ `flags.antialiased` ビットが立っている場合は `α *= sqrt(max(det(Σ_raw), 0.0) / max(det(Σ_2d), 1e-12))`。
- **α 先判定 & 固有値半径**：必ず先に `if (alpha < 1.0 / 255.0) cull;` を判定してから `cutoff = min(3.0, sqrt(2.0 * log(255.0 * alpha)))` を計算（`log` 負値 NaN 防止）。固有値 `λ1 >= λ2` から `r_major = cutoff * sqrt(λ1)`, `r_minor = cutoff * sqrt(λ2)`。最大半径は `maxRadiusPx = 0.5 * max(internalWidth, internalHeight)` でクランプ（極大スプラットの縁切れは既知の仕様として明記）。`r_major < 0.5` はカリング。
- **SH 評価（I7）**：Inria 準拠の定数・符号・`(x, y, z)` 順。`dir = normalize(invChunkLinear * p_world_rel)`。Stream C は係数主導 `[k][rgb]`（`k = 0..14`, `u8` を `[-1, 1]` へ復号、度数 1〜2 はゼロ埋め）。最終色は `max(color, 0.0)` でクランプ。
- **ラスタライズ（I11 / N1）**：
  - 不透明パスとは**別の `GPURenderPass`**：`colorAttachment { loadOp: 'load', storeOp: 'store' }`、`depthStencilAttachment { view: depthView, depthReadOnly: true }`（`depthLoadOp` / `depthStoreOp` は**指定しない**）。`setViewport(0, 0, internalWidth, internalHeight, 0, 1)`。
  - **Topology**：`triangle-strip`、**4 頂点/インスタンス**（`drawIndirect` の `vertexCount = 4, instanceCount = sortedCount, firstVertex = 0, firstInstance = 0`）。
  - 頂点シェーダは 4 隅の σ 単位ローカル座標 `u ∈ {(-1,-1),(1,-1),(-1,1),(1,1)} * cutoff` ではなく、軸長にすでに `cutoff` が掛かっているため、正規化ローカル座標 `v ∈ {(-1,-1),(1,-1),(-1,1),(1,1)}` に対してフラグメント側で `r2 = dot(v, v) * (cutoff^2)` または `majorAxisPx` に `1σ` を持たず **`majorAxisPx` に `r_major`（cutoff 込み）＋ `v` は `[-1, 1]`、かつ `u16` 予約領域 `[18..20)` に `f16` で `cutoff` を格納**して `g = exp(-0.5 * dot(v * cutoff, v * cutoff))` を計算する！
    - ※`[18..20)` の予約 2B に `cutoff`（f16、範囲 `[0, 3.0]`）を入れることで、クアッド範囲もガウス減衰も完全厳密になる！
  - フラグメント：`alpha = min(0.99, a * g)`、`if (alpha < 1.0 / 255.0) discard;`、出力 `vec4(rgb * alpha, alpha)`（premultiplied over：`srcFactor: 'one', dstFactor: 'one-minus-src-alpha'`）。
  - **color.a マスク保護（ADR-0003）**：EDL パスは常に 3DGS パスより**前**に実行する順序（ADR-0003 §3）を厳守するため、3DGS パスの `writeMask` は `ALL` で問題ない（明記）。

---

## 5. 専用 CPU ソート Worker 比較ベースライン（C2）

- **アーキテクチャ**：
  - `createViewer`（メインスレッド）が専用ソート Worker（`splatSort.worker.ts`）を生成し、`MessageChannel` のポートを描画 Worker へ渡して直結する（ネスト Worker を回避）。
  - `crossOriginIsolated === true` 下で **`SharedArrayBuffer`** にソート用座標・チャンク ID 配列と出力 `sortedRefs` バッファを共有（`host=main` や非分離環境では Transferable フォールバック）。
- **公平比較ルール**：
  - ソート対象は GPU と同じガードバンド付き視錐台カリング＋**同一キー写像（I3）＋同一ビット幅（16/24/32bit）**。
  - 非同期に実行し、描画側は常に「最新完了済みの CPU ソート結果」を `queue.writeBuffer` で `cpuSortedRefs` へアップロードして **GPU と全く同じ `splatProject → splatRaster` 経路** で描画する。
  - 計測項目：`cpuSortMs`（ソート Worker 内の `performance.now`）、`cpuUploadMs`（`writeBuffer` 時間）、`orderStalenessFrames`（最新ソート完了からの経過フレーム数）、`sortsPerSec`。
  - 比較ベンチマークは `host=worker` に限定し、実行順バイアスを避けるため GPU / CPU を交互に実行し実行順を JSON に記録する。

---

## 6. PLY / SPZ ローダ & ロード API（I7 / I8）

- **ロードコマンド（コピー転送回避）**：`{ type: 'loadSplatFile'; name: string; file: Blob }`（`ArrayBuffer` ではなく `Blob` を渡す）。
- **サイズ事前判定**：パース前に `file.size > 500 * 1024 * 1024` なら即座にエラーコード `'too_large'` で拒否。
- **パース場所**：描画ループをブロックしない専用デコード Worker（またはチャンク分割 yield）。パース完了後に `onAssetLoad` イベントを通知：
  - 成功：`{ ok: true, name, splatCount, shDegree, actualShDegree, bounds: { min, max }, parseMs, warning?: string }`
  - 失敗：`{ ok: false, name, code: 'too_large' | 'unsupported_format' | 'bad_header' | 'truncated', message }`
- **PLY 仕様**：
  - `binary_little_endian` の `float` 属性のみ受理（`ascii` / `binary_big_endian` / SuperSplat 圧縮 PLY は `'unsupported_format'`）。CRLF 対応、ヘッダのプロパティ順から動的にバイトオフセット算出。
  - `rot_0` = w（Inria 規約、正規化＋最大絶対値成分を正に符号揃え）、`scale_*` = log、`opacity` = logit、NaN/Inf 除外。
  - `f_rest_*`（チャンネル主導 R15/G15/B15）を GPU Stream C の係数主導 `[k][rgb]` へ転置。
- **SPZ 仕様**：
  - `file.stream().pipeThrough(new DecompressionStream('gzip'))` で展開。
  - 16B ヘッダ検証：`magic = 'NGSP' (0x5053474e)`, `version ∈ {2, 3}`, `numPoints <= 3_000_000`, `shDegree ∈ {0, 1, 2, 3}`, `fractionalBits`, `flags`（未知フラグ・未知バージョンは `'unsupported_format'`）。
  - SoA 順デコード：位置（24bit 固定小数点）、α（u8 シグモイド後）、色（SH0、colorScale `0.15`）、スケール（`u8 / 16 - 10`）、回転（v2: 3B xyz→w 復元 / v3: 4B smallest-three）、SH（係数主導 `[k][rgb]`）。
- **座標系**：データは書き換えず `ChunkTransform` のレイヤー線形部で吸収（PLY RDF / SPZ RUB → ビューア基準座標系）。AABB > 4,096m 時はグリッド分割または警告を返す。

---

## 7. FrameContext / TimestampRing / 統計 / TS 公開型拡張（I6 / I10 / I11 / N8）

### 7.1 `FrameContext` と 7 パス `TimestampRing`
- `Renderer` のパス定義を 7 パスへ拡張：`scene`, `splatOrder`（cull/scan/compact）, `splatSort`（GPU Radix Sort）, `splatProject`（投影・SH 評価）, `splatRaster`, `upscale`, `overlay`（`TimestampRing` は 7 パス = 14 クエリ × 3 リング）。
- **実行パスマスク（N8 / I6）**：フレームごとに実行したパスのビットマスクを保持し、未実行パス（非 3DGS シーンやソート間引きフレームの `splatOrder` / `splatSort`）は `gpuMs: null` とする。`gpuTotalMs` は **実行したパスの GPU 時間合計**（`timestamp-query` 未対応時のみ `null`）。
- **GPU vs CPU 順序生成コストの公平比較（I-3）**：`BenchmarkResult.splat.orderMsP50 / orderMsP95` を導入し、GPU 側は `splatOrder + splatSort`、CPU 側は `Worker 内 sortMs + uploadMs` を同一土俵で比較する。
- 統計読み戻しは `controlAndStats` の 3 スロット非ブロッキングリング（2〜3 フレーム遅延を許容・仕様明記）。

### 7.2 `@webviewer/core` 追加公開型（後方互換維持）

```ts
export type SceneMode = 'boxes' | 'points' | 'jitter' | 'zfight' | 'splats' | 'splats_occluded';
export type SplatSortBackend = 'gpu' | 'cpu';
export type SplatSortKeyBits = 16 | 24 | 32;
export type SplatShDegree = 0 | 3;
export type AssetLoadErrorCode = 'too_large' | 'unsupported_format' | 'bad_header' | 'truncated';

export interface AssetLoadEvent {
  ok: boolean;
  name: string;
  splatCount?: number;
  shDegree?: SplatShDegree;
  actualShDegree?: SplatShDegree;
  bounds?: { min: [number, number, number]; max: [number, number, number] };
  parseMs?: number;
  warning?: string;
  code?: AssetLoadErrorCode;
  message?: string;
}

export interface ViewerSettings {
  // 既存フィールド維持 + 以下を追加（mergeSettings で全列挙・数値検証必須）
  splatCount: number;                 // 100_000 .. 2_500_000 (default 1_000_000; 合成シーンのみ有効)
  splatSortBackend: SplatSortBackend; // default 'gpu'
  splatSortKeyBits: SplatSortKeyBits; // default 16
  splatShDegree: SplatShDegree;       // default 0
  splatSortThrottleHz: 0 | 30;        // default 0
}

export interface PassTimingMs {
  name: 'scene' | 'splatOrder' | 'splatSort' | 'splatProject' | 'splatRaster' | 'upscale' | 'overlay';
  gpuMs: number | null;
}

export interface SplatTelemetry {
  totalSplats: number;
  visibleSplats: number;
  culledSplats: number;
  quadAreaPx: number;
  overdrawRatio: number;
  actualShDegree: SplatShDegree;
  sortsPerSec: number;
  sortSkipRatio: number;
  sortMs: number | null;
  uploadMs: number | null;
  orderStalenessFrames: number;
  loadedAssetName: string | null;
}

export interface FrameTelemetry {
  // 既存フィールド維持 +
  splat: SplatTelemetry | null;
}

export interface BenchmarkConfig {
  // 既存フィールド維持 +
  splatCount?: number;
  splatSortBackend?: SplatSortBackend;
  splatSortKeyBits?: SplatSortKeyBits;
  splatShDegree?: SplatShDegree;
  splatSortThrottleHz?: 0 | 30;
  simulateInteraction?: boolean;      // true 時はベンチ中も interacting 扱いにして間引きを検証
  runOrderLabel?: string;             // GPU/CPU 交互実行の順序記録用
}

export interface BenchmarkResult {
  // 既存フィールド維持 +
  passExecutedCounts?: Record<string, number>;
  splat?: {
    sortBackend: SplatSortBackend;
    keyBits: SplatSortKeyBits;
    shDegree: SplatShDegree;
    actualShDegree: SplatShDegree;
    sortDomainCount: number;
    visibleSplatsP50: number;
    overdrawRatioP50: number;
    sortMsP50: number | null;
    sortMsP95: number | null;
    orderMsP50: number | null;        // GPU: splatOrder + splatSort, CPU: sortMs + uploadMs
    orderMsP95: number | null;
    uploadMsP50: number | null;
    uploadMsP95: number | null;
    sortsPerSec: number;
    sortSkipRatio: number;
    orderStalenessP95: number;
    runOrderLabel?: string;
  };
}

export type ViewerCommand =
  // 既存コマンド維持 +
  | { type: 'loadSplatFile'; name: string; file: Blob }
  | { type: 'clearLoadedSplat' };

export interface ViewerController {
  // 既存メソッド維持 +
  onAssetLoad(listener: (event: AssetLoadEvent) => void): () => void;
}
```

### 7.3 ロード済みファイルとシーンの関係 & URL パラメータ
- ロード済み `.ply` / `.spz` がある場合、`splats` / `splats_occluded` シーンではロード済みデータを優先描画する（`clearLoadedSplat` で合成シーンへ戻る）。`splatCount` は合成シーンのみ有効。
- URL パラメータ：`?scene=splats|splats_occluded&splatCount=1e6&sort=gpu|cpu&sortBits=16|24|32&sh=0|3&sortThrottle=0|30&simulateInteraction=true`。

---

## 8. テスト分担 & 完了条件（I9）

- **Vitest 単体テスト（Node 環境・`packages/core/test/`）**：
  - `ArenaPageAllocator`（確保・拡張・エポック遅延解放・既定 limits 上限・SH3 格下げ計算）
  - `splatPacking`（smallest-three 角度誤差 `< 0.2°`、`±q` と最大成分同値ケース、f16 logScale、SH0 `[-0.5, 1.5]`、`ProjectedSplat` 24B オフセット一致）
  - ソートキー写像（単調性・境界・16/24/32bit）
  - CPU 安定ソート（大量同値キー・全 ref 重複欠落なし）
  - PLY / SPZ パーサー（最小バイナリフィクスチャ・SH 転置・SPZ v2/v3・エラーコード 4 種）
  - `mergeSettings` 新フィールド検証
- **実ブラウザスモーク（`packages/core/test/browser/smoke.mjs`）**：
  - GPU Radix Sort の正当性：**`N ∈ {1, 255, 256, 65_537, 1_000_000}`（＋大量同値キー）で GPU 出力順列が CPU 安定ソートと完全一致すること**
  - `?limits=default` で 250 万スプラット（SH0）および SH3 格下げが `uncapturederror = 0` で動くこと
  - ソート間引き（`sortThrottleHz = 30`, `simulateInteraction = true`）時のインデックス整合性・RT 再確保 0 回
  - `splats_occluded` での Early-Z 不透明遮蔽確認
  - GPU ソート vs CPU 専用 Worker ソートの比較動作
