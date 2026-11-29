# ADR-0001: WebGPU メモリ＆バインディング契約（Arena / Page / Chunk 3層構造）

- **Status**: Accepted（Phase 0-A で型定義のみ先行実装、本体アロケータは Phase 0-B/C で実装）
- **Context**:
  - WebGPU コアには bindless（可変長バッファ配列）が存在せず、`maxStorageBuffersPerShaderStage` の既定値は `8`、`maxStorageBufferBindingSize` の既定値は `128MB` である。
  - チャンク／ページ単位で個別に `GPUBuffer` を確保・バインド・`destroy()` する設計では、バインディング数上限への抵触、D3D12 ヒープ生成スパイク、3DGS のグローバル back-to-front ソート破綻（チャンク境界アーティファクト）、および LRU 粒度の粗さが発生する。

## Decision

GPU メモリ管理を以下の **3 層構造 ＋ 連続ソート作業バッファ** で統一する。

### 1. Arena（物理 GPUBuffer 層）
- アセット種別・ストリームごとに確保する大きな `GPUBuffer`。
- 1 Arena のサイズは `min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize, TARGET_ARENA_BYTES)`（目安 128〜256 MB）。
- 起動時または粗いステップでのみ確保し、ストリームあたり最大 `N` 個（例：`N <= 4`）を **固定のバインディングスロット** に配置する。
- 全確保は必ず `GpuResourceTracker` を経由し、`pushErrorScope('out-of-memory')` で保護する。

### 2. Page（固定長 LRU・割り当て単位）
- Arena 内部を固定長スロット（例：65,536 要素/ページ、256B アライン）に分割した単位。
- 割り当て・解放は **フリーリストによる論理管理** とし、`buffer.destroy()` を頻繁に呼ばない（断片化とスパイクを防止）。
- 可変長メッシュ（頂点/インデックス）は Arena 内のサイズクラス（buddy / TLSF 相当）で管理する。
- LRU 破棄には SSE 優先度・ヒステリシス・上位 LOD 常駐（親ノード保護）を適用する。

### 3. Chunk（論理データ単位）
- COPC ノード、3DGS チャンク、3D Tiles メッシュタイルなどの論理データ単位。1 つ以上の Page を専有する。

### 4. Page Table（物理アドレス解決）
- `StorageBuffer` 上のテーブルで `pageSlot -> { arenaIdx, baseElementOffset, elementCount, chunkId }` を保持する。

### 5. 3DGS グローバルソートとの接続（ページ非依存）
- 3DGS の前処理コンピュートパスが Page Table 経由で可視スプラットのみを抽出し、**連続した作業バッファ**（`sortKey: u32`, `globalRef: u32 = (pageSlot << 16) | localIdx`、および投影済みスプラット配列）へ決定的コンパクション（prefix-sum）で書き出す。
- GPU Radix Sort とラスタライズパスは、この連続作業バッファのみを扱うため、ページ境界を跨いでも完全な back-to-front 順序が保たれる。
- 同時描画予算 250 万スプラット時、key/value ping-pong は約 40MB となり、既定 `128MB` の 1 バインディングに収まる。

### 6. 機能ティア＆テスト要件
- 起動時にアダプタの limits 上限まで引き上げつつ、**`?limits=default`（WebGPU 既定 limits 強制）でもエラー 0 件で動作すること**を必須テスト条件とする。
