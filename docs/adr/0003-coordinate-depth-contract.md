# ADR-0003: 座標・深度・合成・ピッキング契約

- **Status**: Accepted（Phase 0-A で Camera64 / ChunkTransform / Reversed-Z / 合成骨格を実装）
- **Context**:
  - 単体〜数 km 街区・地理座標（平面直角座標系や ECEF / 3D Tiles）を同一空間で扱う際、素朴な `f32` 座標・標準 Z バッファ・チャンク別 UniformBuffer はジッター・Z ファイティング・バインド上限を引き起こす。
  - また 3DGS が深度書き込みを行わないため、EDL・半透明メッシュ・空間ピン/計測のピッキング仕様を事前に定義しないと v0.1 で破綻する。

## Decision

### 1. 座標契約（`ChunkTransform` `f64` アフィン ＋ CPU RTC ＋ `ChunkTable`）
- **ワールド座標規約**：ビューアのワールド空間は **y-up（RUB）** とし、z-up 系の地理空間（ENU / LAS / 3D Tiles）は `viewerFromZUp`（X 軸 −90°、`(x,y,z) → (x,z,-y)`）を線形変換へ合成して取り込む。
- すべての論理チャンク（点群ノード・3DGS チャンク・3D モデルタイル）は、ワールドへの変換 `worldFromChunk` を **`f64` アフィン変換（3×3 行列 ＋ `f64` 平行移動）** として保持する：
  - `worldFromChunk = layerTransform ∘ crsToEnuAffine(chunk) ∘ chunkLocal`
  - 投影座標系（平面直角座標系等）→ ENU 変換は、チャンク原点における**ヤコビアンによるアフィン近似**で吸収する（チャンク範囲 ≤ 100m なら曲率誤差 < 1mm）。
- **チャンクローカル範囲制限**：`f32` 相対座標精度を保証するため、チャンク内ローカル頂点座標の絶対値上限を `<= 4,096m`（推奨数 100m 以下）とする。u16 量子化点群はノード AABB 基準とする。
- **鉛直基準メタデータ**：各レイヤーは鉛直基準（楕円体高 / 標高 T.P. 等とジオイド高オフセット）をメタデータとして保持し、数十 m の上下ズレを防止する。
- **カメラ＆RTC 計算**：
  - `Camera64` は位置・注視点を `f64`、回転を `f64` クォータニオンで保持する。
  - 毎フレーム CPU 側（`f64`）で各チャンクの `cameraRelative = worldFromChunk - cameraPos` を計算し、`f32` の **3×4 行列（48B/チャンク）** に落として **StorageBuffer の `ChunkTable`** に一括書き込みする（UniformBuffer の 64KB 制限を回避）。
  - ビュー行列は回転のみ（カメラ原点 = `(0, 0, 0)`）。シェーダは `chunkTable[chunkId]` を参照して描画する。
  - 3DGS レイヤーに回転がある場合は、SH 評価時に視線方向をレイヤー回転の逆行列で変換する。
  - 将来 TAA 等の動きベクトルを導入する際は、RTC 原点が毎フレーム移動するため前フレームとのカメラ差分を `f64` で補正する。

### 2. 深度規約（Phase 0-A から必須固定）
- **Reversed-Z**：深度クリア値 `0.0`、`depthCompare: 'greater'`、無限遠 far、WebGPU NDC z 範囲 `[0, 1]`。`near` はシーン距離に応じて動的に設定する。
- **フォーマット**：`depth32float` 固定（ステンシルはオプション機能依存を避けるため不使用）。※WebGPU 仕様上、`depth32float` に対する `copyTextureToBuffer` はサブリソース全体コピーに限定されるため、ピッキング等の部分読み出しは `TEXTURE_BINDING` を用いた Compute Shader の `textureLoad` → StorageBuffer → `copyBufferToBuffer` 経由で行う。
- **Usage**：`RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC` を付与し、後段の EDL・オーバーレイ深度テスト・Compute 深度プローブに対応させる。
- **マルチサンプリング**：Phase 0-A〜0-C は **`sampleCount = 1` 固定**（MSAA は 3DGS ブレンド帯域を約 4 倍に悪化させ深度 resolve も自前になるため不採用。AA は将来ポストプロセスで検討）。

### 3. パス合成規則と 3DGS 非深度の扱い
1. **Opaque Pass（内部解像度）**：3D モデル（不透明）＋ 点群を描画し深度を書き込む。カラーバッファの `alpha` チャネルは **EDL 用の種別マスク専用**（`mesh = 0.0`, `point = 1.0`）とし、ピッキング種別・レイヤー判定には使用しない（EDL OFF 時に 3DGS ブレンドで上書きされるため）。
2. **EDL Pass（オプション）**：種別マスクが `point` の画素のみに Eye-Dome Lighting を適用し、メッシュ輪郭の不要な黒縁を防ぐ。
3. **3DGS Pass（内部解像度）**：深度バッファを **read-only アタッチメント** として Early-Z テストしつつ、premultiplied over で合成する。
4. **半透明メッシュ（近似）**：3DGS パスの後に描画する（前後関係は近似であることを仕様上明記）。深度を保持したいレイヤー透過にはディザ（スクリーンドア）透過も選択肢とする。
5. **Upscale → Overlay Pass（ネイティブ解像度）**：内部カラーを Swapchain（`alphaMode: 'opaque'`）へアップスケール後、空間ピン・計測線などのオーバーレイをネイティブ解像度で描画し、内部深度テクスチャをシェーダでサンプリングして手動深度テストする。

### 4. ピッキング契約（v0.1 空間ピン・計測の前提）
- **フレーム整合**：ピック要求は次の描画フレームのエンコーダ内（`splatRaster` 後）で処理し、`FrameSnapshot`（`camera f64`, `near`, `fov`, `canvas/internal` 寸法, `activeScale`, `frameId`）を用いて逆投影する。
- **不透明（メッシュ・点群）**：Compute Shader の `depthProbe`（`textureLoad` 3×3、中心優先・無効時のみ近傍最近傍）で深度を取得し、種別・`layerId`・`featureId` は同一フレームの 3×3 pick-matrix 専用オンデマンド ID パス（`rg32uint` + 専用 3×3 `depth32float`、バンドル不使用）で取得する。
- **3DGS（非深度）**：同一 Compute Pass 内で `projectedOut`（index 降順 = front-to-back、件数は GPU `controlAndStats[15]`）に対し、不透明中心深度 `dOpaque` より手前のスプラットのみを対象にセグメント対数透過率スキャンを行い、累積透過率 `T` が初めて `0.5` 未満となるスプラットの中心深度を採用する（表示順基準・中心深度近似）。不透明深度と比較し手前のヒットを最終結果とする。
