# パフォーマンス優先アーキテクチャ & ベンチマーク設計（Rev.2 — Claude Opus 5.5 レビュー反映済み）

> 本ドキュメントは **「Web × 内蔵 GPU（iGPU）で大規模な点群・3Dモデル・3DGSをストレスなく同時閲覧する」** ための技術設計と、Phase 0 の検証計画・Go/No-Go 基準を定義します。
> 3 つの低レイヤ設計契約の厳密な仕様は [docs/adr/](./adr/) に分離しています。

---

## 1. ターゲット環境・基準機・Go/No-Go 判定基準

### 基準機（ハードウェア検証マトリクス）
Apple Silicon（TBDR：タイル内ブレンド完結）は Intel/AMD（IMR：LPDDR 共有帯域消費）より 3DGS ブレンドが大幅に速く出るため、**必ず IMR 系 iGPU を主基準**とする。

| 区分 | 基準機イメージ | 位置づけ |
|---|---|---|
| **IMR 主基準機** | Intel Iris Xe（LPDDR4x） / AMD Radeon 680M・780M 相当 | **Go/No-Go 判定の基準** |
| **TBDR 確認機** | Apple Silicon M1 / M2 ベース機 | Safari / Chrome での動作確認 |
| **下限参考機** | Intel UHD 620 級 | Performance モードの下限把握（参考値） |

### ブラウザティア・メモリ上限
- **Tier 1**：Chrome / Edge（Windows D3D12、macOS Metal）
- **Tier 2**：Safari 26+（Apple Silicon）
- **Tier 3**：Firefox（ベストエフォート）
- **タブメモリ安全圏**：JS ヒープ ＋ GPU リソース計上合計 **1.0〜1.5 GB 以内**（VRAM キャッシュ上限 512MB〜1,024MB）

### パス別 GPU 時間予算と Go/No-Go 閾値（Phase 0-B/C 目標）
条件例：Iris Xe 相当、1080p、Balanced（内部解像度スケール `0.75x`）、連続描画ベンチマークモード（AC / バッテリー双方を記録）。

| パス | 60fps 目標時の予算目安 |
|---|---|
| 不透明パス（3Dモデル ＋ 点群） | 4.0 ms |
| 3DGS 前処理コンピュート（カリング・投影・SH・キー生成） | 1.5 ms |
| 3DGS GPU ソート（Reduce-then-scan LSD Radix） | 3.0 ms |
| 3DGS ラスタライズ（ブレンド） | 5.0 ms |
| EDL / アップスケール合成 | 1.0 ms |
| ネイティブ解像度オーバーレイ | 0.5 ms |
| 余裕 | 1.5 ms |
| **合計** | **16.5 ms** |

- **必須（Go ライン）**：**p95 フレーム時間 ≤ 33.3 ms（30 fps 下限）**、33 ms 超過フレームスパイクの局所化、`uncapturederror = 0`、10 分連続走行でメモリ単調増加なし
- **目標**：**p95 フレーム時間 ≤ 16.7 ms（60 fps）**、メインスレッド `longtask`（> 50 ms）= 0 件（Worker ホスト時）
- **静止時**：操作終了後 0.5 秒以内に `submit = 0/秒` かつ rAF 停止（GPU 負荷 ≒ 0%）

---

## 2. リポジトリ・モジュール構成（モノレポ）

```text
WebViewer/
├── package.json               # npm workspaces (Node 24 / npm 11)
├── tsconfig.base.json
├── packages/
│   └── core/                  # UI/DOM/React 非依存の描画エンジン本体（lintでDOM/React import禁止）
│       ├── src/
│       │   ├── contracts/     # ADR 0001〜0003 準拠の型定義（Arena/Page/Chunk, 3DGS, Coordinate/Depth）
│       │   ├── gpu/           # ケイパビリティ検出・Device/Lost復帰・GpuResourceTracker・固定フレームグラフ
│       │   ├── host/          # RenderHost 抽象化（Worker+OffscreenCanvas 既定 / Main フォールバック）
│       │   ├── camera/        # Camera64（f64 位置/注視点/クォータニオン、Reversed-Z、動的near）
│       │   ├── scheduler/     # オンデマンド描画スケジューラ（Idle/Interacting/Settling/Continuous）
│       │   ├── scene/         # ChunkTransform / ChunkTable / Phase 0-A 合成ストレステストシーン
│       │   ├── metrics/       # TimestampQuery リング読み戻し・p50/p95/p99 統計・ベンチマークランナー
│       │   └── api/           # シリアライズ可能な統一 ViewerAPI（コマンド/イベント骨格）
│       └── test/              # Vitest 単体テスト（RTC f64, Reversed-Z, 統計, スケジューラ）
├── apps/
│   └── web/                   # React + TypeScript + Vite（軽量UIシェル・設定・ベンチマークHUD）
├── tools/                     # （Phase 2 以降）Rust 製 最適化・変換パイプライン
└── docs/
    ├── requirements.md
    ├── performance-architecture.md
    └── adr/                   # 低レイヤ設計契約（0001〜0003）
```

---

## 3. 統合 WebGPU レンダーパイプライン設計

> **重要前提**：WebGPU は**単一キュー**であり、コンピュートパスとレンダーパスは直列に実行・加算される（非同期コンピュートキューは前提にしない）。

```mermaid
flowchart LR
    CPU["CPU (Worker)<br/>Camera64(f64) / LOD / ChunkTable(f32 3x4)"] --> PRE["1. Compute Pre-pass<br/>視錐台カリング / 3DGS投影・SH・キー生成<br/>Fill面積集計"]
    PRE --> OPQ["2. Opaque Pass (内部解像度)<br/>3Dモデル(Batched) + 点群(頂点プリング)<br/>Reversed-Z depth32float 書込 + color.aマスク"]
    OPQ --> SORT["3. Compute Sort Pass<br/>Reduce-then-scan LSD Radix Sort<br/>(操作中は間引き可)"]
    SORT --> EDL["4. Optional EDL Pass<br/>点群マスク画素のみ適用"]
    EDL --> GS["5. 3DGS Raster Pass (内部解像度)<br/>Depth Read-Only (Early-Z)<br/>Premultiplied Over"]
    GS --> TR["6. Translucent Mesh (近似)<br/>3DGS 後に描画 / またはディザ透過"]
    TR --> UP["7. Upscale Pass<br/>内部RT → Swapchain"]
    UP --> OV["8. Overlay Pass (ネイティブ解像度)<br/>ピン・計測線（内部深度手動テスト）"]
    OV -.->|"クリック時のみ"| PK["9. Pick Pass<br/>深度読戻し + 3DGS GPUレイクエリ"]
```

### 3 つの低レイヤ設計契約（詳細は ADR 参照）
1. **メモリ＆バインディング契約** → [ADR-0001: Arena / Page / Chunk 3層構造](./adr/0001-arena-page-chunk.md)
   - bindless 非依存・`maxStorageBuffersPerShaderStage = 8` 既定値で成立する 3 層プール設計と、ページ境界を壊さない連続ソート作業バッファ
2. **3DGS GPU レイアウト＆コスト制御契約** → [ADR-0002: 3DGS 統一 GPU レイアウトとコストモデル](./adr/0002-3dgs-gpu-layout.md)
   - コア 32B/splat（Stream A 16B ＋ Stream B 16B の SoA）＋ オプション Stream C（SH 分離）、`unpack2x16float`（`shader-f16` 非依存）、距離キー `|p-c|^2`、前処理コンピュートによる投影済み 16〜24B 出力、Fill Budget
3. **座標・深度・合成契約** → [ADR-0003: 座標・深度・合成・ピッキング契約](./adr/0003-coordinate-depth-contract.md)
   - `ChunkTransform`（`f64` アフィン）→ 毎フレーム CPU `f64` 計算 → `f32` 3×4 StorageBuffer Chunk Table、**Reversed-Z ＋ 無限遠 far ＋ `depth32float` ＋ `sampleCount = 1`**、不透明マスク＋EDL＋3DGS 合成規則と 3DGS ピッキング方式

### その他の必須エンジニアリング基盤
- **ケイパビリティ・プローブ & デバイス復帰**：
  - 起動時にオプション機能（`timestamp-query`, `subgroups`, `shader-f16`, `indirect-first-instance`, `texture-compression-*`, `float32-blendable/filterable`）とアダプタの積集合を要求し、主要 limits を引き上げる。`?limits=default` で既定 limits 強制テストを必須化。
  - `uncapturederror` をカウント表示し、`device.lost` 時は全 GPU リソースを再生成して自動復帰する（テスト用 `device.destroy()` トリガを用意）。
- **スレッド配置（`RenderHost`）と転送制御**：
  - `Worker + OffscreenCanvas` を本命、Main スレッドをフォールバック（`?host=main|worker`）。
  - デコード Worker → 描画 Worker へ `MessageChannel` + `Transferable` で直接転送し、アップロード予算（8〜16MB/フレーム）でスパイクを防止。
  - Vite dev/preview で **COOP/COEP ヘッダ**を設定し、`crossOriginIsolated` を HUD 表示。
  - パイプライン生成は `createRenderPipelineAsync` で事前ウォームアップ。
- **内部解像度スケール（旧：動的 DPR）**：
  - 内部カラー／深度テクスチャはキャンバス最大サイズで 1 回確保し、スケール変更時は **viewport 縮小＋アップスケール**のみでテクスチャ再確保を発生させない。
  - キャンバスリサイズは `ResizeObserver`（`devicePixelContentBoxSize` 優先、`maxTextureDimension2D` クランプ）をデバウンス処理。
  - Swapchain は `getPreferredCanvasFormat()` ＋ `alphaMode: 'opaque'`。
- **リソース追跡（`GpuResourceTracker`）＆ 論理解放**：
  - 全バッファ／テクスチャ確保を単一入口に通し、ラベル・カテゴリ・バイト数を計上（大きな確保は `pushErrorScope('out-of-memory')` で保護）。
  - LRU 解放は `buffer.destroy()` の連発を避け、Arena 内スロットの**論理フリーリスト返却**で行う。1 回の submit は 100ms 未満に抑え Windows TDR を回避する。

---

## 4. アセット別フォーマット・描画方針（Phase 0-B/C〜Phase 1）

- **点群**：COPC (`.copc.laz`) ＋ 3D Tiles Point Cloud。描画は**頂点プリングによるクアッド描画**（WebGPU の `point-list` は 1px 固定のため）。Performance は四角（`discard` なし＝Early-Z維持）、Quality は丸。ノード AABB 基準 u16×3 ＋ rgba8 の 8〜12B/点。将来 Compute ラスタ化を検討する場合は WebGPU 準拠の **u32 `atomicMin` 2パス方式**（64bit atomic は WebGPU 非対応のため使わない）。
- **3DGS**：Streamed `.sog`（多段 LOD）/ `.spz` / 小〜中規模 `.ply`。GPU ソートは WebGPU 前方進行保証に依存しない **Reduce-then-scan 型 LSD Radix Sort**（8bit 桁、workgroup storage ≤ 8KB、`dispatchWorkgroupsIndirect`、prefix-sum 決定的コンパクション）。0-B で CPU Worker 計数ソートともベンチマーク比較する。
- **3Dモデル**：3D Tiles **1.0 (b3dm) および 1.1 (glTF)**、単体 GLB（Draco / Meshopt / KTX2）。頂点属性に `FeatureID` を持ち（`indirect-first-instance` に依存しない）、フィーチャ状態 StorageBuffer と 2D テクスチャ配列／アトラス＋`GPURenderBundle` でドローコールとエンコード負荷を削減する。

---

## 5. ベンチマーク手法 & テストデータセット

### ベンチマーク手法
- 平均 FPS ではなく **p50 / p95 / p99 フレーム時間、パス別 GPU 時間（3本リングの非ブロッキング `timestamp-query` 読み戻し／未対応時は `onSubmittedWorkDone` 代替＋N/A明示）、33ms 超過フレーム数、`PerformanceObserver('longtask')` 件数** を JSON 出力する。
- 計測時は **Continuous モード**を強制し、URL パラメータ（例：`?bench=orbit&points=3e6&scale=0.75&host=worker`）で決定的カメラパスを再現（ウォームアップ 3 秒＋本計測 20 秒以上、耐久試験は 3〜5 分＋AC/バッテリー記録）。

### 公開オープンデータ（Phase 0-B/C〜Phase 1 実データ検証用）
| 種別 | データセット例 | フォーマット | 備考・ライセンス注意 |
|---|---|---|---|
| 点群（中規模ストリーミング） | Hobu Autzen Stadium（約 1,000 万点）/ SoFi Stadium | `.copc.laz` | HTTP Range Request 直読み可（Autzen は億点級ではなく中規模検証用） |
| 点群（超大規模） | USGS 3DEP Lidar（Planetary Computer） | `.copc.laz` | SAS トークン署名・CORS を事前確認 |
| 3DGS（単体・圧縮） | Voxel51 / Inria シーン、Open3D / NVIDIA サンプル | `.ply` / `.spz` | Inria 系学習済みモデルは**非商用ライセンス**に注意 |
| 3DGS（大規模 LOD） | PlayCanvas Streamed SOG サンプル ＋ `@playcanvas/splat-transform`（MIT） | Streamed `.sog` | 多段 LOD ストリーミング検証の本命 |
| 3Dモデル（大規模街区） | Project PLATEAU（3D Tiles 1.0 b3dm / 1.1）、Cesium `3d-tiles-samples`、Khronos `glTF-Sample-Assets` | 3D Tiles / `.glb` | PLATEAU は 1.0 (b3dm) 混在に留意 |

---

## 6. 開発・検証ロードマップ

1. **Phase 0-A：WebGPU 最小基盤 ＋ 契約型定義 ＋ ベンチマーク HUD（今回着手）**
   - モノレポ（`packages/core` + `apps/web`）、COOP/COEP、ケイパビリティプローブ、`device.lost` 復帰、`GpuResourceTracker`
   - 固定フレームグラフ（Scene → Upscale → Overlay）、Reversed-Z `depth32float`、内部解像度スケール（再確保ゼロ）、オンデマンド描画スケジューラ、`RenderHost`（Worker 既定 / Main フォールバック）
   - `Camera64`（f64）＋ `ChunkTransform` / `ChunkTable` 最小実装
   - 合成ストレステストシーン（インスタンス箱 1〜5 万個、頂点プリング点群 10 万〜500 万点、1e7m ジッター検証、5km/1cm Zファイティング検証）
   - HUD（DOM 直接 2〜4Hz 更新）＋ 決定的ベンチマークランナー（JSON 出力）＋ Vitest 単体テスト
2. **Phase 0-B：3DGS 前処理 ＋ GPU Radix Sort ＋ ラスタライズ単体ベンチマーク**（CPU Worker ソート比較含む）
3. **Phase 0-C：点群（COPC Octree）＋ 3Dモデル（バッチ化）＋ 3 種深度合成・EDL・Arena/Page LRU 実証**
4. **Phase 1：ベース v0.1 機能実装**（レイヤー管理、空間ピン、簡易計測、3DGS ピッキング、`ViewerAPI`、実データローダ）
5. **Phase 2 以降**：Rust 裏最適化パイプライン、エージェント/プラグイン機構、内蔵コンソール、Tauri GUI 化
