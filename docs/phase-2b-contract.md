# Phase 2B（Rust 最適化パイプライン `tools/optimizer`）設計仕様 & 契約（Rev.2 — Claude 設計レビュー全件反映済）

> 本ドキュメントは **Phase 2B（Rust 最適化バックエンド `tools/optimizer`：LAS/LAZ→COPC 1.0・3DGS PLY→SOG v2 / Streamed SOG・GLB→3D Tiles 1.1）** の確定設計契約です。
> Rev.1 に対する Claude Opus 5.5 (`xhigh`) 設計レビュー（Critical 7 / Important 9 / 12 項目チェックリスト）をすべて反映しています。
> 将来の Phase 2C（Tauri デスクトップ GUI）から `optimizer-core` クレートを直接リンク可能とし、全クレートを純 Rust・許容ライセンス（`MIT / Apache-2.0 / BSD-3-Clause / ISC / Zlib / Unicode-3.0`、**`cc`/`cmake`/`*-sys` 禁止**）に統一します。

---

## 1. Cargo ワークスペース & 依存クレート固定（I4, I5, I6, N5）

```text
tools/optimizer/
  Cargo.toml                     # edition = "2024", resolver = "3", rust-version = "1.96"
  Cargo.lock                     # コミットしてバージョン完全固定
  deny.toml                      # 許容ライセンス & cc/cmake/*-sys 禁止チェック設定
  crates/
    optimizer-core/              # 純 Rust ライブラリ（Send + Sync、Tauri 直結）
      src/
        lib.rs                   # OptimizeProgress, OptimizeReport, CancelToken, 公開エントリ
        error.rs                 # OptimizerError (thiserror)
        atomic.rs                # 同一ディレクトリ .partial 原子リネーム（Windows 共有リトライ）・Drop 掃除
        copc.rs                  # LAS/LAZ -> ADD Octree -> COPC 1.0 (.copc.laz)
        sog.rs                   # 3DGS PLY -> SOG v2 (.sog Store ZIP) & Streamed SOG (lod-meta.json)
        zip_store.rs             # 約 80 行の純 Rust Store-only ZIP ライタ（crc32fast・固定 DOS 時刻）
        tiles.rs                 # GLB -> 純 Rust 頂点クラスタリング HLOD -> 3D Tiles 1.1 (.glb + tileset.json)
    optimizer-cli/               # CLI バイナリ `webviewer-opt`
      src/
        main.rs                  # copc | sog | tiles | inspect | auto（NDJSON 進捗・JSON レポート・終了コード 130）
```

### 固定依存クレート（すべて crates.io 検証済・純 Rust・C/C++ ビルドゼロ）
| クレート | バージョン | ライセンス | 用途 |
|---|---|---|---|
| `laz` | `0.14.0`（または `0.12.x`、スパイクで `laz-perf@0.0.7` バイト一致実証版を固定） | `Apache-2.0` | LAZ v3 layered 圧縮/展開（PDRF 6/7/8 + Extra Bytes） |
| `image-webp` | `0.2.4` | `MIT OR Apache-2.0` | ビット厳密ロスレス WebP (VP8L) エンコード／デコード検証 |
| `crc32fast` | `1.5.6` | `MIT OR Apache-2.0` | Store-only `.sog` ZIP CRC-32 |
| `rayon` | `1.12.0` | `MIT OR Apache-2.0` | Octree ノード並列 LAZ 圧縮・WebP 並列エンコード（順序決定論 collect） |
| `serde` / `serde_json` | `1.0.229` / `1.0.154` | `MIT OR Apache-2.0` | マニフェスト・NDJSON・レポート |
| `clap` | `4.6.10` | `MIT OR Apache-2.0` | CLI 引数解析 |
| `thiserror` | `2.0.21` | `MIT OR Apache-2.0` | 構造化エラー |

- ※ `zip` クレートおよび C++ `meshopt` クレートは採用しない（`cc`/`cmake`/`*-sys` 依存を完全排除）。`unicode-ident`（`proc-macro2` 経由の `Unicode-3.0`）を許容リストへ明記。`.gitignore` に `tools/optimizer/target/` を追加済。

---

## 2. Pipeline A：LAS/LAZ → COPC 1.0 (`.copc.laz`) 厳密バイト契約（C1, C2, C3, I3）

### 2.1 LAS 1.4 + COPC 1.0 + LASzip VLR 厳密レイアウト（C1）
- **Public Header（375 B）**：
  - `version = 1.4`, `header_size = 375` (`@94`), `global_encoding`: WKT bit4 (`1 << 4`) をセット。
  - `offset_to_point_data >= 589`（全 VLR 末尾 `<= offset_to_point_data`）。
  - `point_data_record_format = (6 | 7 | 8) | 0x80`（圧縮ビット `0x80` 必須）。`record_length >= 30 (PDRF 6) / 36 (PDRF 7) / 38 (PDRF 8)`。
  - **点数**：レガシー `@107` / `@111` は **`0`** とし、拡張 `u64` 点数 `@247` および `by_return` `@255` に実点数を書き込む（`copcLoader.ts` は `@247` のみ読む）。
  - **EVLR**：`start_of_first_evlr` (`@235`)・`number_of_evlrs` (`@243`) を設定。
- **VLR #1（必ず先頭 VLR）— COPC Info VLR（54 B ヘッダ + 160 B ペイロード）**：
  - `user_id = "copc\0..."` (`@377`), `record_id = 1` (`@393`), `record_length_after_header = 160` (`@395`)。
  - ペイロード（`@429..589`）：`center: [f64; 3]` (`@429`), `halfsize: f64` (`@453`), `spacing: f64` (`@461`), `root_hier_offset: u64` (`@469`), `root_hier_size: u64` (`@477`), `gpstime_minimum: f64` (`@485`), `gpstime_maximum: f64` (`@493`), `reserved: [u64; 11] = 0`。
- **VLR #2 — LASzip VLR（`user_id = "laszip encoded"`, `record_id = 22204`）**：
  - `compressor = 3`（LayeredChunked）、`chunk_size = u32::MAX`（可変長チャンク、COPC 1.0 必須）。
  - **重要（C2）**：`laz-perf@0.0.7` の `ChunkDecoder.open(pdrf, recLen, ptr)` は VLR を読まず **LAZ v3 layered デコーダのみ**を持つため、VLR アイテムおよび圧縮器は **`Point14` / `RGB14` / `RGBNIR14` / `Byte14` すべて明示的に version `3`（NOT version `4`！）** を使うこと！
  - **必須スパイクゲート**：実装冒頭で Rust `laz` クレートで圧縮した PDRF 6 / 7 / 8（+ Extra Bytes）チャンクを Node の `laz-perf@0.0.7` WASM で復号し、**1 バイト残らず完全一致**することをテストで実証してから本実装へ進む。
- **Point Data 領域 & Hierarchy EVLR**：
  - `pointOffset` に `i64` チャンクテーブルオフセットを書き込み、各 Octree ノードの独立 LAZ チャンク（先頭 8 B プレフィックスなし）を `pointOffset + 8` から連続配置し、最終チャンク直後に可変長チャンクテーブルを書き込む。
  - Hierarchy EVLR（60 B ヘッダ：`user_id = "copc"`, `record_id = 1000`）を配置し、`root_hier_offset = evlr_start + 60` とする。
  - 各 32 B エントリ：`{ d: i32, x: i32, y: i32, z: i32, offset: u64 (ファイル絶対位置), byte_size: i32, point_count: i32 }`（サブページ参照は `point_count == -1`）。空ノードは省略、同一キー重複は禁止。

### 2.2 ADD Octree 構築 & 入力正規化（C3, I3）
- **入力 PDRF 変換（I3）**：PDRF 0/1/2/3 → 6/7 へ正規化（分類フラグ・スキャン角 `deg / 0.006`・リターンビット・GPS 無し時は `0.0`）。RGB/NIR はデータセット全体で 8bit/16bit を判定し 8bit なら全点 `× 257` で 16bit 正規化。WKT VLR (`2112`) はコピー、GeoTIFF のみの場合は警告。未対応 PDRF 4/5/9/10 は明示エラー。
- **ADD Octree 不変条件（C3）**：
  - 各点はちょうど 1 ノードのみに属する（`sum(node.point_count) === header.point_count`）。
  - ルート立方体 `[center - halfsize, center + halfsize]` は **逆量子化後の全点** を包含し、8 子領域の分割境界は `copcBounds` と一致する半開区間。
  - `spacing = 2.0 * halfsize / voxel_grid`（既定 `voxel_grid = 128`）。
  - **深度上限 `<= 31`**（重複点による無限再帰を防ぐため上限到達時は過密葉として格納）。ノード単位の展開サイズ `point_count * rec_len <= 256 MiB` を保証。
  - メモリモデル：Phase 2B では入力点群のインメモリ処理上限（既定 `50M` 点 / RAM 見積りログ）を明示し、超過時はエラーまたは将来の外部バケッティングへ案内する。

---

## 3. Pipeline B：3DGS `.ply` → SOG v2 (`.sog`) & Streamed SOG (`lod-meta.json`) 厳密契約（C4, C5, I4, I5）

### 3.1 SOG v2 エンコード厳密式（C4 — `sogLoader.ts` 完全一致）
- **軸変換なし**：`sogLoader.ts` が PLY と同一の `linear = diag(1, -1, -1)` を適用するため、Rust 変換側では **一切軸反転しない**。
- 非有限値を含むスプラットはドロップし、`count >= 1` を検証。単体 SOG は `count <= 3,000,000`（超過時は `--mode bundle` を拒否し `--mode streamed` を案内）。テクスチャ寸法は `W, H <= 16384`（同一データセット内で全平面同一 `(W, H)`）。
- `means`：`n = sign(v) * ln(1 + |v|)` → `mins/maxs` 算出（`max == min` 時は `q = 0`）→ `q = round(clamp((n - min)/(max - min), 0, 1) * 65535)` → `means_l`（下位バイト）・`means_u`（上位バイト）。`means.files = ["means_l.webp", "means_u.webp"]`。
- `scales`：**log 領域そのまま（`exp` しない）** で 3 軸共通の 256 エントリ 1D k-means（固定シード決定論）コードブックを作成し RGB へ格納、`A = 255`。
- `quats`（v2 smallest-three）：`wxyz` 正規化（ゼロ長は `[1,0,0,0]`）、最大絶対成分 `idx ∈ 0..3` が負なら 4 成分すべて符号反転、`A = 252 + idx`、残り 3 成分を `clamp(round((c / sqrt(2) + 0.5) * 255), 0, 255)` で RGB へ格納。
- `sh0`：**生 `f_dc_0..2`**（`0.5 + SH_C0 * f` ではない！）の 256 エントリ共通コードブックを作成し RGB へ格納、`A = clamp(round(sigmoid(opacity) * 255), 0, 255)`。
- 任意 `shN`（SH bands 1–3）：`f_rest` は PLY のチャネル主導 `channel * coeffs + k` から読み取り、パレット（`palette <= 65535`、`palette_rows = ceil(palette / 64)`、幅 `64 * coeffs`、ピクセル位置 `label * coeffs + k`）＋ 256 エントリ `codebook` ＋ 16bit `labels.webp`（`r = label & 0xFF`, `g = label >> 8`, `b = 0`, `a = 255`）を生成。
- 非 α 平面（`means_l/u`, `scales`, `centroids`, `labels`）は **`A = 255`** とする。
- **WebP（I4）**：`image-webp = 0.2.4` でロスレス VP8L エンコードし、Rust テストで `A = 0`（非ゼロ RGB）および `A = 252..255` の往復ビット一致を検証。
- **`.sog` ZIP（I5）**：自前 Store-only ZIP ライタ（`crc32fast`・圧縮方式 `0`・フラグ `0`・固定 DOS 時刻 `1980-01-01 00:00:00`・アーカイブ直下フラット名・ZIP64 なし・重複なし・`<= 256` エントリ）。

### 3.2 Streamed SOG (`lod-meta.json` v1) 厳密契約（C5）
- **`filenames[]`** は必ず **非バンドル SOG ディレクトリの `meta.json` 相対パス**（例：`lod0/meta.json`、`.sog` 不可！）。`environment` は環境チャンクがあるときのみ出力。
- `version: 1`, `lodLevels`, `hierarchical: true` とし、各ノードは **`<= 1` 個の `lods` エントリ（キー `== node.level`）** を持つ（葉 `level = 0`、ルート `level = lodLevels - 1`）。
- **空ノード禁止**：`count === 0` の `lods` は絶対に書かない（REPLACE 切替時の穴を防止するため、空ノードは枝刈りする）。
- `bound: { min, max }` は軸反転前の生座標で、スプラット半径（約 `3 * exp(maxScale)`）でパディング。
- 総ノード数 `<= 50,000`、深度 `<= 64`、子分岐数 `<= 8`（`childrenCut` が予算内に収まるため）、葉ノード群は入力スプラットをちょうど 1 回ずつ分割し、各葉は目標 `16k–64k`（小テストデータでは `--min-node-splats` で調整可能）、ラン範囲 `[offset, offset + count)` は連続。
- **粗 LOD 集約アルゴリズム（固定）**：各親ノードの粗 LOD は **自部分木の葉のみ** から重要度 `sigmoid(opacity) * exp(s0 + s1 + s2)` 上位＋空間ボクセル層化サンプリングで `target_count = max(1, child_total / 4)` 点を選出し、代表スプラットの log-scale を `+ln(cbrt(subtree_leaf_total / target_count))` だけ補正して多段階層でも面積被覆を維持する（`count < child_total` を厳守、1 ファイル上限はランタイム 64 MiB キャッシュに収まる既定 `262,144` スプラット）。

---

## 4. Pipeline C：GLB → 3D Tiles 1.1 厳密座標・RTC・REPLACE 契約（C6, C7, I1, I2）

### 4.1 座標系と RTC（C6 — 二重回転・90° 回転ゼロ）
- `@webviewer/core` の変換は `viewerFromZUp * tileWorld * yUpToZUp * gltf`（`viewerFromZUp * yUpToZUp === I`）。
- **GLB 頂点・法線は Y-up のまま保持する**（Y→Z ベイクすると 90° 横倒しになるため禁止！）。
- **`tileset.json` の `boundingVolume.box` は Z-up** で記述する：Y-up AABB 中心 `(cx, cy, cz)`・半辺 `(hx, hy, hz)` → Z-up `box = [cx, -cz, cy, hx, 0, 0, 0, hz, 0, 0, 0, hy]`。
- **`tile.transform` は原則省略（単位行列）** とし、RTC オフセット（`f64` タイル中心）は **各タイル GLB のルートノード `translation`（JSON `f64`）** に格納する（`CESIUM_RTC` は使用しない）。`|center| > 5,000 km` の場合は `tilesetLoader.ts` が ECEF/ENU 経路に入るため警告を出力する。

### 4.2 GLB 出力・FeatureID・純 Rust 簡略化・REPLACE ツリー（C7, I1, I2）
- **GLB 出力規約（I1）**：
  - 単一 BIN バッファ（4 B アライン・sparse なし・`TRIANGLES` のみ）。
  - `u16` インデックスは **`verts <= 65535`** のときのみ使用（`65536` 以上は `u32`）。
  - `_FEATURE_ID_0`（glTF 仕様準拠：`<= 65535` は `UNSIGNED_SHORT`、`<= 2^24` は `FLOAT`、超過時は密リマップまたはエラー。`UNSIGNED_INT` は使用しない）＋ `EXT_mesh_features: { featureIds: [{ attribute: 0, featureCount }] }` を出力（入力が `_BATCHID` なら `_FEATURE_ID_0` へ移行、無ければ元ノード添字から衝突しない名前空間で合成してバッチ化によるピッキング退行を防止）。共有テクスチャは出力ディレクトリ内の `textures/<n>.<ext>` へ 1 度だけ書き出し、各タイル GLB から相対 `image.uri` で参照する。
  - 入力ノード変換は `f64` でベイクし、`det(linear) < 0` 時は三角形ワインディング反転＋法線再正規化。
  - `baseColorFactor`・`baseColorTexture`・`TEXCOORD_0`・`KHR_texture_transform`・`alphaMode`/`alphaCutoff`・`KHR_materials_unlit`・`EXT_texture_webp`・`KHR_texture_basisu` を維持。Draco / Meshopt / スキン付入力 GLB は明示エラー（`UnsupportedInput`）。
- **純 Rust 頂点クラスタリング簡略化（I2）**：
  - 親タイル LOD は自部分木全三角形に対し、空間グリッド `(cell, material_idx, feature_id)` キーで頂点クラスタリング（位置・法線・UV・色平均、縮退三角形除去）を純 Rust で実行し、親でもテクスチャ・マテリアル・FeatureID を維持する。
- **REPLACE ツリー規則（C7）**：
  - 全ルート（外部 `sub_*.json` 含む）に `refine: "REPLACE"` を明記。各入力三角形はちょうど 1 葉に所属。
  - `geometricError` は親 > 子へ厳密単調減少し、葉は `0.0`。空葉は生成しない。
  - 外部参照タイル（`content.uri = "sub_*.json"`）は `children` を持たない。分岐数 `<= 8`、ファイル当たりタイル `<= 50,000`、深度 `<= 64`、外部ネスト深度 `<= 16`、`extensionsRequired` は空（省略）。

---

## 5. 原子書込・キャンセル・決定論・テスト配線（I7, I8, I9, N4）

- **原子書込 & キャンセル（I7）**：
  - 単体ファイルは同一ディレクトリの `<out>.partial` へ書き込み後リネーム（Windows 共有ロック時は短いバックオフリトライ）。ディレクトリ出力は `<out>.partial-<pid>` へ生成し完了時リネーム（既存時は `--force` 必須）。
  - `Arc<AtomicBool>` キャンセルトークンをノード／チャンクループでチェックし、`Drop` ガードで `.partial` を確実掃除。CLI は Ctrl-C でキャンセル発火・終了コード `130`。
  - 進捗レポータは `Send + Sync`、最大 `10 Hz` へスロットルし、NDJSON は camelCase＋`type: "progress"`・`schemaVersion: 1`・固定 `stage` enum を出力。
- **決定論（I8）**：`BTreeMap`・入力順／キー順ソート・`rayon` の順序保持 `collect`・固定シード k-means・固定 ZIP タイムスタンプにより、同一入力からビット同一出力を保証。
- **テスト配線（I9）**：
  - `npm test` には `cargo` を混ぜず高速性を維持。
  - `cargo test --workspace` + `cargo clippy --workspace --all-targets -- -D warnings` で Rust 単体・結合テスト＆往復検証（`image-webp` の `A=0 / A=252..255` 含む）。
  - 小さな Rust 生成ゴールデン成果物を `packages/core/test/fixtures/phase2b/` へ配置し、Vitest（`packages/core/test/phase2bOptimizer.test.ts`）で実 `laz-perf@0.0.7`・`sogLoader`・`streamedSog`・`tilesetLoader` 互換を常時検証。
  - ルート `package.json` に任意実行スクリプト `npm run test:optimizer` を追加し、`cargo build --release` → CLI 実変換 → `CORE_SMOKE_MODES=phase2b` Chrome WebGPU 描画・ピッキング・ストリーミング E2E を一気通貫実証する！
