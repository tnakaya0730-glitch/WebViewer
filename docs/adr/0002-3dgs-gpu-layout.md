# ADR-0002: 3DGS 統一 GPU メモリレイアウトとコスト制御モデル

- **Status**: Accepted（Phase 0-A で型定義のみ先行実装、ソート＆描画実装は Phase 0-B）
- **Context**:
  - 入力フォーマット（`.ply` / `.spz` / Streamed `.sog`）が異なっても、描画パイプラインは単一の GPU レイアウトで扱いたい。
  - 生 `f32`（SH3 込み約 248B/splat）や 3D 共分散の `f16×6` 保存（ダイナミックレンジ不足で mm 級スプラットが 0 に潰れる）は iGPU 帯域・品質の両面で破綻する。
  - IMR 系 iGPU（Intel/AMD）ではスプラット数以上にオーバードロー（ブレンド帯域）とソート時間が支配的になる。

## Decision

### 1. 統一 GPU メモリレイアウト（コア 32B/splat・SoA 分離）
すべての 3DGS 入力を Worker デコード時に以下の GPU 構造へ正規化する。TS / WGSL / 将来の Rust 間での構造体アライメント差異を避けるため、WGSL 側は `array<vec4<u32>>` として読み込み、`bitcast` およびコア機能 `unpack2x16float`（`shader-f16` 拡張に非依存）で展開する。

- **Stream A（16 bytes/splat — カリング＆キー生成用・ホットストリーム）**
  - `pos: vec3<f32>`（12B：チャンクローカル座標）
  - `colorOpacity: u32`（4B：`rgba8` — RGB は SH0 DC を拡張レンジ `[-0.5, 1.5]` 相当へ写像し高次 SH 加算前のクランプを回避、A はシグモイド後不透明度）
- **Stream B（16 bytes/splat — 投影・幾何計算用）**
  - `rot: u32`（4B：正規化クォータニオンの smallest-three `2-10-10-10` パック）
  - `scaleXY: u32`（4B：`pack2x16float` による log-scale X, Y）
  - `scaleZ_shIdx: u32`（4B：下位 16bit = f16 log-scale Z、上位 16bit = u16 SH codebook index）
  - `flags: u32`（4B：chunkId / LOD レベル / 選択状態。※複数 3DGS レイヤー識別子 `layerSlot` はページ単位で `uPageTable[slot].x` に格納し、Stream B `flags` と二重管理しない）
- **Stream C（オプション — SH 高次成分 SH1〜SH3）**
  - **方式 a（PLY / SPZ 由来）**：`u8 × 45` を 48B ストライドで保持
  - **方式 b（SOG 由来）**：Stream B の `u16` codebook index ＋ 共有 codebook バッファ
  - パイプラインの `override` 定数で切替。**SH0 モード時は Stream C を一切バインドしない**。
- 3D 共分散は保存せず、前処理コンピュートパスで `R · S · Sᵀ · Rᵀ` を都度計算する（帯域律速のため約 50 FLOP の ALU は十分安価）。
- 同時描画予算 250 万スプラット時、Stream A+B 合計は `2.5M × 32B = 80MB` となり既定 limits 内に収まる。

### 2. 前処理コンピュートパスとコスト制御
- **前処理パス**：視錐台カリング、3D→2D 共分散/コニック計算、SH 評価（レイヤー回転時は視線方向を逆回転）、ソートキー生成を一括実行し、頂点シェーダ用に **16〜24B の投影済みスプラット** を出力する（4 頂点ごとの SH 再評価を防止）。
- **ソートキー**：カメラからの二乗距離 `|p - c|²` を採用（純粋な回転のみでは順序が不変）。キー幅は設定可能（Balanced: 16bit 2パス、Quality: 24/32bit）。
- **操作中のソート間引き**：カメラ移動中はソート頻度を間引き（例：`<= 30Hz`）可能とし、間引きフレームでは前フレーム順を流用する。
- **オーバードロー抑制（Fill Budget）**：
  - クアッド半径は固定 3σ ではなく α 依存カットオフ `σ · sqrt(2 ln(255α))`（最大 3σ クランプ）を採用。
  - 極小（< 0.5px）・ほぼ透明なスプラットを前処理で棄却し、画面上最大サイズをクランプ。
  - 前処理でクアッド面積の総和を `atomicAdd` 集計し、HUD 表示および内部解像度スケール / LOD 制御に利用する。
- **ソートアルゴリズム**：WebGPU には前方進行保証が無いため Onesweep は採用せず、**Reduce-then-scan 型 LSD Radix Sort**（8bit 桁、workgroup storage ≤ 8KB、`dispatchWorkgroupsIndirect`、prefix-sum 決定的コンパクション）を基準実装とする（`subgroups` は存在時のみ使うサイズ非依存最適化）。
