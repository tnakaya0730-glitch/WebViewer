# Phase 1A（ベース v0.1 コア機能）設計仕様 & インターフェース契約（Rev.2 — Claude Opus 5.5 レビュー全項目反映済み）

> 本ドキュメントは **Phase 1A（ベース v0.1：統一レイヤー管理・不透明＋3DGS 統合ピッキング・空間ピン・2 点間計測・WebGPU ネイティブ解像度オーバーレイ・カメラブックマーク・統一 `ViewerAPI`）** の確定仕様および `@webviewer/core` ↔ `apps/web` 契約です。
> Claude Opus 5.5 設計レビュー（Critical 6 / Important 10 / Nice 9 / 確定チェックリスト全項目）をすべて反映済みであり、Codex Sol / Luna は本仕様に厳密準拠して並列実装します。
> Phase 0（ベンチマーク・スモーク・8 パス統合パイプライン）の完全な後方互換と回帰ゲート（p95 悪化 ≤ 3%）を維持します。

---

## 1. 確定設計方針（レビュー選択項目の最終決定）

1. **複数 3DGS レイヤー方針（C5-3 案 a 採用）**：`SplatPipeline` は `{ layerSlot, dataset }[]` を単一 Arena へ合成し、単一のグローバル back-to-front Radix Sort を維持する（ADR-0001 §5）。SH0/SH3 混在時は全体を SH3 とし、SH0 レイヤーの Stream C は **`0x80` 埋め**（`(128-128)/127 = 0`、`0x00` 埋め厳禁）。合計上限は `MAX_SCAN_ELEMENTS`（4,194,304）、切り捨て発生時は `LayerState.status = 'truncated'`＋警告通知。
2. **カメラ `fovYDeg`（I7 案 b 採用）**：Phase 1A では `60°` 固定（`CameraBookmark.fovYDeg` は将来のスキーマ互換のため `60` で保存し、検証のみ行う）。
3. **DOM ラベルの `occluded`（I6 採用）**：GPU 側のビルボードマーカーはアンカー深度テストでゴースト表示（α 0.35）を行う。DOM ラベル側では 1A で `occluded` の GPU 非同期読み戻しを行わず（不要な帯域・遅延回避）、Transferable 配列で `visible / behind / offscreen` のみ同期する。

---

## 2. レイヤー管理 & 変換・透過設計（C5 / C6 / I1 / I2 / I3）

### 2.1 正本・リビジョン分離・レガシー互換（C5）
- **描画対象の正本を `LayerManager` のレイヤー集合**とする。
  - `settings.scene` は「合成プリセットレイヤーの初期投入（`point_octree` / `city_hlod` / `splats` / `splats_occluded` / `integrated`）」および「レガシー 4 シーン選択（`boxes` / `points` / `jitter` / `zfight`）」を担う。
  - レガシー 4 シーンでは `layers: []` とし、`scene.wgsl` にはレイヤー機能を混ぜない（Phase 0 ベンチ完全維持）。
- **構造リビジョン vs プロパティリビジョン**：
  - **構造変更（`addLayer` / `removeLayer` / レガシー load）**：GPU バッファ再構築・再 prepare が必要。
  - **プロパティ変更（`visible` / `opacity` / `transform` / `name` / `pickable`）**：**`prepare()`・フレーム中断・データセット同一性変化・頂点再アップロードを一切起こさない**。`sortRevision` を上げるのは 3DGS の `transform` または `visible` 変更時のみ。
- **コマンド互換規則**：
  - 新コマンド `addLayer` は常に**新規レイヤー追加**（`focus?: boolean` で自動フォーカスを制御、既定 `false`）。
  - レガシーコマンド（`loadSplatFile` / `loadGlbFile` / `loadCopcUrl` / `loadTilesetUrl`）は **同種レガシーレイヤーを置換**し、既存 `smoke.mjs` / `phase0c.mjs` の動作を 100% 維持する。
- 非表示ストリーミングレイヤーは `setRoots` から除外（常駐ノードは LRU 任せで保持し再表示を高速化）。

### 2.2 レイヤー変換と全系伝播（C6）
- **変換式（y-up ワールド空間）**：
  - `worldFromChunk = T(pivot + translation) · R(intrinsic Y→X→Z = yaw→pitch→roll) · S(uniform scale) · T(-pivot) · base`
  - `pivot` はロード時の初期 bounds 中心で固定し `LayerState.transform.pivot` として保持。
  - `scale` は `1e-3 <= scale <= 1e3` の一様正スケールのみ許可（負値・鏡映・非一様禁止）。
- **全系伝播ルール（必須）**：
  - **LOD・視錐台カリング**：各ルートにレイヤー変換を保持し、`sphere' = (T(center), scale * radius)` と `error' = scale * error` で SSE・視錐台判定を行う（変換リビジョンでキャッシュ）。
  - **`ChunkTableManager`**：各スロットに `{ layerId, baseTransform }` を保持し、レイヤー変換変更時に `layer ∘ base` を再合成して RTC 更新。
  - **3DGS**：`state.data.chunks` は不変の base として保持し、毎フレーム `writeView` で `layer ∘ base` を合成して書き込む。ソートキー範囲 `farBoundSq` には **変換後ワールド AABB（全可視 3DGS レイヤーの和）** を使用。SH 逆回転と共分散変換は既存 `project.wgsl`（`localDirection` / `viewRot * linear * R * S`）がすでに処理するため **シェーダへ逆回転 uniform を追加しない（二重回転禁止）**。
  - **メッシュ法線**：`mesh.wgsl` で `normalize((chunkLinear * normal))` によりレイヤー回転へ追従させる（一様スケールのため逆転置不要）。
  - **`LayerState.bounds` と `focusLayer`**：変換後 OBB のワールド AABB を返す。

### 2.3 レイヤー透過度と Early-Z 維持（I1 / I2 / I3）
- **メッシュ（I1 — 2 パイプライン必須）**：
  - `mesh.wgsl` に `override DITHER: bool = false` を導入し、初期化時に **opaque 版（`discard` なし＝Early-Z 完全維持）** と **dither 版（4×4 Bayer 内部解像度画素閾値 `discard`）** の 2 パイプラインを `createRenderPipelineAsync` で事前作成する。
  - 不透明度は `chunkSlot` 索引の `chunkMeta` StorageBuffer（`{ layerSlot, opacityBits, flags }`）から VS で読み `flat` で FS へ渡す（頂点再アップロードゼロ）。
  - `GPURenderBundle` 再記録は **opaque↔dither 所属変化（`opacity === 1.0` を跨いだ瞬間）のみ**。スライダー操作中の `bundleRecordCount` 増加は 0 回。
  - ※ADR-0003 §3.4 の半透明メッシュパスは Phase 1A 非スコープ。
- **点群（I2）**：`chunkMeta` の `opacity` を読み、**量子化ローカル座標 `(packed[idx], packed[idx+1])`** からの決定的ハッシュ `hash(xy, z) / 2^32 < opacity` で VS 退化間引き（アリーナ配置に非依存、ID パスでも同一判定）。
- **3DGS（I3）**：`uPageTable[slot].x` に `layerSlot` を格納し、レイヤー可視性・不透明度は **Uniform テーブル（256 レイヤー × 16B）** で渡す（Storage 本数を増やさない）。**`project.wgsl` のみ**で `alpha` 読込直後に `alpha *= layerOpacity` を適用（cutoff・棄却・Fill Budget・raster・pick が完全一致）。非表示レイヤーは `cull.wgsl` で除外。

---

## 3. 統合ピッキング設計（C1 / C2 / C3 / C4 / I4 / I9）

### 3.1 入力規約・フレーム整合・並行性（C2 / I9）
- **入力座標**：`u, v ∈ [0, 1)`（キャンバス CSS ボックス左上原点）。範囲外は即 `{ hit: false, error: 'out_of_bounds' }`。クリック起点のみ（ホバー非スコープ）。`pickable: false` のレイヤーは全種別共通で「奥を遮蔽するがヒットしない（ブロッキング）」扱いとする。
- **単一実行経路**：ピック要求はキューへ積み、**次の描画フレームのエンコーダ内（`splatRaster` の直後）** で実行する。スケジューラが `idle` なら `invalidate('data')` で 1 フレーム起こす。
- **`FrameSnapshot` 固定**：エンコード時に `{ frameId, cameraPos64, cameraRot64, fovYRad, near, canvasW, canvasH, internalW, internalH, activeScale, splatGeneration, targetsGeneration }` を要求へ添付し、逆投影は必ずこのスナップショットで行う。
- **画素マッピング & 3×3 規則**：
  - `ix = clamp(floor(u * internalW), 0, internalW - 1)`, `iy = clamp(floor(v * internalH), 0, internalH - 1)`
  - 画素中心 NDC：`ndcX = ((ix + 0.5) / internalW) * 2 - 1`, `ndcY = 1 - ((iy + 0.5) / internalH) * 2`、アスペクトは `canvasW / canvasH`。
  - **中心優先 3×3**：中心画素が有効（`d > 0`）なら中心を採用し、無効時のみ近傍 8 画素中の最大 Reversed-Z（最近傍）を採用。
- **読み戻しプール & 1 回解決保証（I9）**：`MAP_READ | COPY_DST` ステージングプール（同時実行上限 `4`、超過時は `'busy'` で即返却）。全 `requestId` に対し **ちょうど 1 回** `PickResult` を返す（失敗理由：`'cancelled' | 'device_lost' | 'disposed' | 'out_of_bounds' | 'busy' | 'timeout'`）。

### 3.2 不透明深度プローブ & 3×3 オンデマンド ID パス（C1 / C3 / I4）
- **C1 厳守**：`depth32float` への 3×3 `copyTextureToBuffer` は禁止。代わりに Compute パス **P0 `depthProbe`**（1 WG）で `textureLoad(depthTex, ...)` により 3×3 の深度（9 × f32）を probe バッファへ書き出し、`copyBufferToBuffer` → ステージングへ転送する。
- **C3 / I4 厳守**：色 `alpha` マスクは使わない。不透明レイヤーが存在する場合、同一フレームエンコーダ内で **3×3 pick-matrix オンデマンド ID パス** を実行する（通常フレームのコストはゼロ、ピック時のみ不透明 VS 約 1 パス分）：
  - 専用 3×3 ターゲット：`rg32uint`（`R = payload + 1` [mesh: `featureId`, point: arena point idx, `0` = ヒットなし]、`G = (kind<<30) | (layerSlot<<16) | chunkSlot`）＋ 専用 3×3 `depth32float`。
  - Pick 行列 `M` で元の clip を画素矩形 `[ix-1, ix+2) × [iy-1, iy+2)` → NDC `[-1, 1]` へ写像。点サイズ・メッシュディザ（元画素座標復元）・点間引きハッシュを通常パスと完全一致させる。
  - バンドル不使用・直接エンコード（同フレームの `drawIndexedIndirect` と `instanceCount` をそのまま使用）、専用パイプライン＋明示的 `GPUPipelineLayout`（または専用バインドグループ）。
  - `PickResult` には `featureKey: { tileUri, localFeatureId }`（永続識別子）と `featureId`（セッション空間、`setFeatureHighlight` と同一）および `frameId` を返す。

### 3.3 3DGS 決定的 GPU レイクエリ（C4 — `splatPick.wgsl`）
- ガード条件：同フレームの `passMask` に `splatRaster` が無い、または `sortedRefs === null` の場合は 3DGS ピック対象外。
- 同一 Compute Pass 内で P0 `depthProbe` に続けて実行（Storage ≤ 6/8 本、WG メモリ < 4KB、オーバーフローなし）：
  - **P1 `csSplatPickSegment`**（`dispatchWorkgroupsIndirect(dispatchArgs, 0)`, WG=256）：
    - 件数は GPU の `controlAndStats[15]` を直接読む（遅延する CPU `sortedCount` は不使用）。
    - `fsSplat` と **完全同一の α 式**（`α = min(0.99, a * exp(-0.5*|local|^2))`、`α < 1/255` は 0）を評価し、**`depth_i <= dOpaque` のスプラットは α = 0** として除外。
    - WG ごとに `segLogT[w] = Σ log(1 - α)` を書き出す（約 16k × 4B = 64KB）。
  - **P2 `csSplatPickResolve`**（1 WG=256）：
    - `segLogT` を **index 降順（front-to-back）** に suffix scan し、累積 `log T` が初めて `ln(0.5)` 未満になるセグメント `w*` を特定。
    - `w*` 内 256 件を index 降順に inclusive scan し、**そのスプラットを含めた直後に初めて `T < 0.5` となる `i*`** を確定、`sortedRefs[i*] >> 16` → `uPageTable[slot].x` から `layerSlot` を取得して `{ hit, i*, depth_i*, layerSlot, T }` を出力。
  - **仕様明記**：3DGS ヒット座標はクリック画素中心 NDC × `depth_i*`（中心深度近似、`approximate: true`）、同キー順・間引き中も含め「実際に表示されている描画順」を基準とする。

---

## 4. オーバーレイ・ラベル・カメラアニメーション（I5 / I6 / I7 / N2 / N5 / N7 / N8）

### 4.1 WebGPU ネイティブ解像度オーバーレイ（I5）
- **ピン**：インスタンス化ビルボードクアッド（SDF 円＋アンチエイリアス、CSS px × `dpr` サイズ）。遮蔽判定は VS でアンカー点周囲 3×3 の内部 `depth32float` を `textureLoad` し、全 9 画素が `anchorDepth * (1 + 1e-4)` より手前のときのみ遮蔽（`flat` で FS へ渡し、可視 α=1.0 / 遮蔽ゴースト α=0.35 でアルファブレンド描画）。
- **計測線**：インスタンス化スクリーン空間太線クアッド（CSS px × `dpr`）。線分は **CPU（f64）でニア平面にクリップ**してから RTC 変換して StorageBuffer（上限 4,096 件）へ書き込む。線の遮蔽は FS 単位で同じ相対 `ε = 1e-4` 深度テスト。
- ※既知の制限：「3DGS は深度を書かないためオーバーレイの遮蔽に寄与しない」を仕様明記。

### 4.2 DOM ラベル投影同期（I6 / N2 / N7）
- GPU マーカーはゼロ遅延追従、DOM テキストラベルは Worker ホスト時に **±1 フレーム**（リーダーオフセットで目立たなくする）。
- 静的メタ（`label`, `color`, 距離テキスト）は `ViewerSnapshot` 側、毎フレーム投影は **`{ frameId, ids: Uint32Array, uvFlags: Float32Array }`（Transferable、`uvFlags = [u, v, flags]`、flags: bit0=visible, bit1=behind, bit2=offscreen）** で通知。発火は「描画したフレームでカメラ・キャンバス・オーバーレイ集合が変化したとき」のみ（idle 時 0 回、同時表示上限 200 件、Web 側は **`textContent` のみ使用・`innerHTML` 禁止**）。
- **計測定義（N5）**：水平距離 = viewer XZ、高低差 `deltaYM = end.y - start.y`（符号付き）。3DGS ヒット端を含む計測は `approximate: true` とし UI で `~` 表示。

### 4.3 `CameraAnimator` & ブックマーク（I7 / N8）
- `CameraAnimator.tick(now)` を `render()` の `beginFrame` 前に実行し、アクティブ中は毎フレーム **`invalidate('camera', now)`** する（`interacting` → 完了 180ms 後に `settling` → 強制ソート＆`settledScale` 1 フレーム → `idle`、`submitsPerSec = 0`）。
- 補間は **orbit パラメータ空間**（`target` f64 線形、`yaw` 最短弧、`pitch` 線形、`distance` 対数、ease-in-out）。`position/target → orbit` 変換で `distance < MinDistance` は拒否、`durationMs ∈ [0, 5000]`（0 は即時）。
- `focusLayer` / `focusAnnotation` / `goToBookmark` / `cameraFlyTo` はすべて共通 `CameraAnimator` を経由。キャンセル条件：ポインタ操作、`cameraReset`、`cameraFocusAabb`、シーン変更、後続 `flyTo`、ベンチ開始（ベンチ中は拒否）。完了/中断時に `onCameraAnimationEnd({ requestId, reason: 'completed' | 'cancelled' | 'rejected' })` を発火。

---

## 5. 統一 `ViewerAPI`・純粋 Reducer・スナップショット契約（I8）

- **純粋 Reducer 共有**：`packages/core/src/api/reducer.ts` に `reduceViewerCommand(state, command) → { state, effects, error }` を置き、ホスト側（同期楽観更新＋UUID 採番）とエンジン側の両方で実行。非同期属性（`layer.status`, `bounds`, `camera` 姿勢）はエンジンイベントでマージ。
- **コマンド結果通知**：全コマンドに任意 `commandId?: string` を付与でき、`onCommandResult({ commandId, ok, code?: 'invalid_argument' | 'not_found' | 'busy' | 'unsupported' | 'budget_exceeded', message? })` でエラーを黙殺せず返す。
- **入力検証表（厳守）**：全数値有限、`opacity ∈ [0, 1]`（範囲外拒否またはクランプは `invalid_argument` 拒否で統一、`ViewerSettings` 数値は既存通りクランプ）、`scale ∈ [1e-3, 1e3]`、`color` = `/^#[0-9a-fA-F]{6}$/`、`id` = `/^[A-Za-z0-9_-]{1,64}$/`、`label <= 128` 文字、`note <= 4096` 文字、件数上限（ピン 4,096 / 計測 1,024 / ブックマーク 256 / レイヤー 256）。派生値（`distanceM` 等）はコマンド入力に受け付けずコアが `f64` 算出。
- **注釈とレイヤーの関係**：`layerId != null` のピン／計測端点は**レイヤーローカル座標**で保持してレイヤー変換に追従させ、`removeLayer` 時は現在ワールド座標へ焼き戻して `layerId = null` へ切り離す。
- **`hostOnly` コマンド（将来エージェント/MCP 非公開）**：`loadSplatFile`, `loadGlbFile`, `addLayer(source.type==='file')`, `destroyDeviceForTest`, `startBenchmark`, `cancelBenchmark`。
- **`onSnapshotChange`**：rAF 単位で coalesce し `revision` 単調増加。カメラ姿勢だけの操作中変化は `onSnapshotChange` に流さず（React 全体の毎フレーム再レンダリング防止）、専用 `onCameraChange`（および settle 時反映）へ分離する。リスナーごとに `structuredClone` せず凍結した不変オブジェクトを共有する。
- **`AssetLoadEvent` 拡張**：`layerId?: string` および `legacy?: boolean` を含め、レガシー UI 状態と `addLayer` 追加レイヤーを明確に分離する。
- **`BenchmarkConfig` 拡張**：`path?: 'legacy' | 'layers'`（既定 `'layers'` で Phase 1A レイヤー経路も回帰計測可能）。
- **WorkerToHost 追加メッセージ**：`pickResult`, `snapshotPatch`, `overlayProjections`（Transferable）, `commandResult`, `cameraAnimationEnd`。
- **開発者 API 公開（N3）**：`globalThis.__webviewerApi` は `import.meta.env.DEV` または `?dev=1` 時のみ公開。

```ts
export type CommandErrorCode = 'invalid_argument' | 'not_found' | 'busy' | 'unsupported' | 'budget_exceeded';
export type PickFailureReason = 'cancelled' | 'device_lost' | 'disposed' | 'out_of_bounds' | 'busy' | 'timeout';
export type LayerStatus = 'loading' | 'ready' | 'error' | 'truncated';

export interface LayerTransform {
  pivot: [number, number, number];          // ロード時 bounds 中心で固定
  translation: [number, number, number];
  rotationDeg: [number, number, number];    // intrinsic Y->X->Z (yaw, pitch, roll)
  scale: number;                            // uniform [1e-3, 1e3]
}

export interface LayerState {
  id: string;
  name: string;
  kind: 'points' | 'mesh' | 'splats';
  source: 'synthetic' | 'file' | 'url';
  status: LayerStatus;
  error?: string;
  visible: boolean;
  pickable: boolean;
  opacity: number;
  transform: LayerTransform;
  capabilities: { opacity: boolean; transform: boolean; pick: boolean };
  verticalDatum?: VerticalDatumMeta;
  bounds: { min: [number, number, number]; max: [number, number, number] } | null;
}

export interface PickResult {
  requestId: string;
  frameId: number;
  screen: { u: number; v: number };
  hit: boolean;
  reason?: PickFailureReason;
  kind?: 'points' | 'mesh' | 'splats';
  layerId?: string | null;
  featureId?: number | null;
  featureKey?: { tileUri: string; localFeatureId: number } | null;
  worldPosition?: [number, number, number];
  distanceM?: number;
  approximate?: boolean;
}

export interface AnnotationPin {
  id: string;
  label: string;
  note: string;
  color: string;
  position: [number, number, number];       // ワールド f64（layerId != null 時は変換後を同期）
  localPosition?: [number, number, number]; // layerId != null 時のレイヤーローカル座標
  layerId: string | null;
  visible: boolean;
}

export interface DistanceMeasurement {
  id: string;
  label: string;
  start: [number, number, number];
  end: [number, number, number];
  startLayerId: string | null;
  endLayerId: string | null;
  startLocal?: [number, number, number];
  endLocal?: [number, number, number];
  distanceM: number;
  horizontalM: number;
  deltaYM: number;
  approximate: boolean;
  visible: boolean;
}

export interface CameraStateSnapshot {
  target: [number, number, number];
  yawRad: number;
  pitchRad: number;
  distance: number;
  fovYDeg: number;
}

export interface CameraBookmark {
  id: string;
  name: string;
  position: [number, number, number];
  target: [number, number, number];
  fovYDeg: number;
}

export interface OverlayProjectionPacket {
  frameId: number;
  ids: Uint32Array;                         // snapshot 上のピン/計測への数値インデックスまたはハッシュ ID
  keys: string[];                           // 静的キー参照（id 解決用）
  uvFlags: Float32Array;                    // stride 3: [u, v, flags] (bit0=visible, bit1=behind, bit2=offscreen)
}

export interface CommandResultEvent {
  commandId: string;
  ok: boolean;
  code?: CommandErrorCode;
  message?: string;
}

export interface CameraAnimationEndEvent {
  requestId: string;
  reason: 'completed' | 'cancelled' | 'rejected';
}

export interface ViewerSnapshot {
  schemaVersion: 1;
  revision: number;
  coordinateSystem: 'viewer-y-up-meters';
  camera: CameraStateSnapshot;
  settings: ViewerSettings;
  layers: LayerState[];
  annotations: AnnotationPin[];
  measurements: DistanceMeasurement[];
  bookmarks: CameraBookmark[];
}

export type AddLayerSource =
  | { type: 'url'; url: string }
  | { type: 'file'; name: string; file: Blob }
  | { type: 'synthetic'; preset: 'point_octree' | 'city_hlod' | 'splats' };

export type ViewerCommand =
  // 既存 Phase 0 コマンドすべて維持（すべて任意 commandId?: string を受理） +
  | { type: 'addLayer'; commandId?: string; id?: string; kind: 'points' | 'mesh' | 'splats'; name?: string; source: AddLayerSource; focus?: boolean }
  | { type: 'updateLayer'; commandId?: string; id: string; patch: { visible?: boolean; pickable?: boolean; opacity?: number; name?: string; transform?: Partial<Pick<LayerTransform, 'translation' | 'rotationDeg' | 'scale'>> } }
  | { type: 'removeLayer'; commandId?: string; id: string }
  | { type: 'focusLayer'; commandId?: string; id: string; durationMs?: number }
  | { type: 'pick'; commandId?: string; requestId: string; u: number; v: number }
  | { type: 'addAnnotation'; commandId?: string; pin: { id?: string; label: string; note?: string; color?: string; position: [number, number, number]; layerId?: string | null; visible?: boolean } }
  | { type: 'updateAnnotation'; commandId?: string; id: string; patch: { label?: string; note?: string; color?: string; position?: [number, number, number]; visible?: boolean } }
  | { type: 'removeAnnotation'; commandId?: string; id: string }
  | { type: 'focusAnnotation'; commandId?: string; id: string; durationMs?: number }
  | { type: 'addMeasurement'; commandId?: string; id?: string; label?: string; start: [number, number, number]; end: [number, number, number]; startLayerId?: string | null; endLayerId?: string | null; approximate?: boolean }
  | { type: 'removeMeasurement'; commandId?: string; id: string }
  | { type: 'clearMeasurements'; commandId?: string }
  | { type: 'saveBookmark'; commandId?: string; id?: string; name: string }
  | { type: 'goToBookmark'; commandId?: string; id: string; durationMs?: number; requestId?: string }
  | { type: 'removeBookmark'; commandId?: string; id: string }
  | { type: 'cameraFlyTo'; commandId?: string; requestId?: string; position: [number, number, number]; target: [number, number, number]; durationMs?: number };

export interface ViewerController {
  // 既存メソッド維持 +
  getSnapshot(): ViewerSnapshot;
  pick(u: number, v: number): Promise<PickResult>;
  onSnapshotChange(listener: (snapshot: ViewerSnapshot) => void): () => void;
  onCameraChange(listener: (camera: CameraStateSnapshot) => void): () => void;
  onPickResult(listener: (result: PickResult) => void): () => void;
  onOverlayProjections(listener: (packet: OverlayProjectionPacket) => void): () => void;
  onCommandResult(listener: (event: CommandResultEvent) => void): () => void;
  onCameraAnimationEnd(listener: (event: CameraAnimationEndEvent) => void): () => void;
}
```

---

## 6. テスト分担 & 回帰ゲート（I10）

- **Vitest（`packages/core/test/`）**：
  - `viewerReducer.test.ts`：純粋 reducer・入力検証ファズ（NaN/範囲外/不正 regex/件数上限）・スナップショット JSON 往復・レイヤー削除時の注釈切り離し
  - `layerTransform.test.ts`：pivot/Y→X→Z 回転/`layer∘base`/z-up 合成・変換後 sphere'/error' SSE・CPU 移植 `makeFootprint`/`localDirection` によるレイヤー＋カメラ同時回転不変性
  - `pickingMath.test.ts`：3DGS `splatPick` CPU リファレンス（index 降順累積・`T<0.5` 境界・同値キー）・画素マッピング＆中心優先 3×3・`1e6〜1e7m` 計測 `f64` 精度
  - `cameraAnimator.test.ts`：bookmark/orbit 往復（pitch clamp・yaw 最短弧）・`flyTo` スケジューラ遷移（`interacting → settling → idle`）・キャンセル/ベンチ拒否
  - `overlayMath.test.ts`：CPU f64 ニアクリップ・後方判定・投影イベント重複排除
- **ブラウザ検証（既存 `smoke.mjs` 回帰維持 ＋ 新設 `packages/core/test/browser/phase1a.mjs`）**：
  - 既知合成シーン（箱面中心・点群・3DGS 壁・`splats_occluded`）でピック座標が許容誤差内
  - EDL ON/OFF で種別と `layerId`/`featureId` 不変（C3 回帰）
  - `interacting`（scale 0.5）と `settled`、ソート間引き中、CPU ソートバックエンドでのピック成功
  - 連打 10 回すべてがちょうど 1 回解決、リサイズ中・デバイスロスト中のピック、`?limits=default` で `uncapturederror = 0`
  - オーバーレイのゴースト画素検査、idle 時 DOM ラベルと GPU マーカー差 ≤ 2px
  - `flyTo` 完了後に `submitsPerSec = 0`、不透明度スライダー操作中に `bundleRecordCount` 増加 0
- **回帰ゲート**：Phase 0-C の 4 条件ベンチを Phase 1A 機能待機状態で再計測し、p95 悪化 ≤ 3% を確認して `reports/phase-1a/` に保存する。
