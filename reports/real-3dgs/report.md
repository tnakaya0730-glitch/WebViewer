# 実データ 3DGS 検証レポート — 6,900 万〜5.17 億 splats Streamed SOG 画質・ストリーミング最適化

**日付**: 2026-12-01  
**検証環境**: Windows 11 / Chrome WebGPU (NVIDIA Blackwell RTX 5060 Ti, `bc7-rgba-unorm`, `vramBudgetMb: 1024`)  
**独立コードレビュー**: Claude Opus 5.5 (`xhigh`)（Critical 1 件・Important 4 件を全件解消＋回帰テスト追加済み）

---

## 1. 実データ検証で発見・解消したボトルネック

PlayCanvas 公式の超大規模 Streamed SOG 実データ（6,900 万〜5.17 億 splats）を直接読み込み・目視チェックしたことで、実データ特有の 4 課題を特定し解消しました：

1. **粗ルート過分割とサブページ内部断片化の解消 (`streamedSog.ts`, `subPageAllocator.ts`, `splatPipeline.ts`)**:
   - 連続粗マージ上限を `4,096` → `32,768` へ引き上げ、最粗ルート数を **180 → 31（教会）/ 208 → 47（街）** へ集約。
   - サブページ粒度を `8,192` → **`4,096` splats**（`MAX_ACTIVE_PAGES = 2048`）へ細粒度化し、単一のコピー可能な 64 KiB `pageUniform` を維持（非ストリーミング時の VRAM を Phase 1C/2A ベースライン `278,947,600 B` と **バイト完全一致**）。
2. **静止カメラでの毎秒 +48 回カットオーバー振動の根絶 (`splatStreaming.ts`)**:
   - 画面外子ノードを選択→全置換カリング→粗親再読込を繰り返していたループを解消し、静止時に **カットオーバー 0・`Submits/s: 0.0`（`idle`）** へ収束。
3. **優先度ベース予算再配分＋穴埋め（hole fill）救済 (`splatStreaming.ts`)**:
   - 予算満杯時に、自身の祖先／子孫を除いた遠方・低優先サブツリーのみを安全に粗化（ドナー回収）し、近接細分化および視界内の未描画穴埋めを餓死させないよう改善。並列遷移上限も `4` → `12` へ引き上げ。
4. **`"environment": null` 互換対応 (`streamedSog.ts`)**:
   - PlayCanvas 公式 `example_poland_02`（2.12 億 splats）等が含む `environment: null` を正常受理。

---

## 2. 実データ 3 シーン実測テレメトリ＆スクリーンショット

| シーン（公式 PlayCanvas Streamed SOG） | 総 splats 数 | 初期起動 | 描画 splats / 常駐ページ | CPU Encode | GPU Total | Sort | 静止時 Submits/s | Overlap / エラー |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Downtown City**（欧州市街地） | **517,396,302**（5.17 億） | **2.15 s** | 909,421 / 268 | **0.37 ms** | **7.23 ms** | 0.87 ms | **0.0 (`idle`)** | **0 / 0** |
| **Poland Town**（街並み・森林） | **212,843,322**（2.12 億） | **1.69 s** | 897,388 / 242 | **0.49 ms** | **6.16 ms** | 0.43 ms | **0.0 (`idle`)** | **0 / 0** |
| **Roman Parish Church**（教会） | **69,035,918**（6,903 万） | **1.99 s** | 543,262 / 149 | **0.45 ms** | **5.01 ms** | 0.28 ms | **0.0 (`idle`)** | **0 / 0** |

![Downtown City 5.17億 splats Streamed SOG](./03-downtown-517m-hq.png)

![Poland Town 2.12億 splats Streamed SOG](./02-poland-212m-hq.png)

![Roman Parish Church 6,900万 splats Streamed SOG](./01-parish-69m-hq.png)

---

## 3. Budget-Target 自動精細化・目標 LOD 直接ジャンプ・穴あき根絶＆2 GB 予算対応

実機フィードバックに基づき、以下を追加実装・Claude Opus 5.5 (`xhigh`) 独立レビュー通過済み：
- **Budget-Target 自動精細化（88% 枠充填＋ヒステリシス）**: 既定 `512 MB`（内蔵 GPU 想定・実 VRAM わずか `152.7 MB`）でも余剰枠を眠らせず自動で LOD 0 へ詰め切り、dGPU 向け任意上限を **`2,048 MB`（最大 ~550 万 splats・2 段階 Radix スキャン拡張）** まで解放。
- **目標 LOD 直接ジャンプ**: 10 段階 LOD を 1 段ずつ踏まず、カメラ距離に見合う目標 LOD フロンティアへ直接ジャンプ（`L9 → L0` を 2 遷移へ短縮、`downtown_02` の遷移回数 **158 → 50 回（3 倍以上削減）**、同一時間で描画 splats **171 万 → 306 万 splats** へ倍増）。
- **高速マウス操作の穴あき根絶**: 視野 1.25 倍ガードバンド＋画面外最粗ルート常駐維持＋一時 CDN 失敗の段階的クールダウン自動復旧（15s→30s→60s→120s）。
- **DOM 直接更新の 3DGS ストリーミング状態 HUD**: `Streaming` / `Budget capped` / `Max detail (LOD 0)` および `描画 splats / 予算 splats / 総 splats` をリアルタイム表示。

| `downtown_02` (5.17 億 splats) | 実 VRAM | JS ヒープ | 描画 splats / 予算枠 | 遷移回数 | Sort | GPU Total | Overlap / エラー |
|---|---:|---:|---:|---:|---:|---:|---:|
| **512 MB（内蔵 GPU 既定）** | **`152.7 MB`** | 38.2 MB | **764,417** / 917,504 | 70 | **0.21 ms** | **5.70 ms** | **0 / 0** |
| **2,048 MB（dGPU 高精細）** | **`679.8 MB`** | 84.4 MB | **3,067,525** / 4,816,896 | **50** | **1.56 ms** | **12.55 ms** | **0 / 0** |

![Downtown 5.17億 splats 512MB 内蔵GPU設定（実VRAM 152.7MB）](./04-downtown-517m-512mb.png)

![Downtown 5.17億 splats 2048MB dGPU高精細（306万アクティブsplats・Sort 1.56ms）](./04-downtown-517m-2048mb.png)

---

## 4. 自動テスト・回帰ゲート結果
- `npm run typecheck` / `npm run lint` / `npm run build`: **PASS**
- `npm test` (Vitest): **190/190 PASS**（祖先ドナー除外・予算満杯穴埋め・親失敗フォールバック・画面外ルート常駐・多段 LOD ジャンプ回帰テスト含む）
- Chrome WebGPU スモーク (`splatPixels`, `phase2a`, `phase2b`, `phase2c`): **全 PASS**
  - `splatPixels`: 2,686 Radix スキャンタイル検証済み
  - `phase2a`: 非ストリーミング VRAM **`278,947,600 B`** バイト完全一致
  - `phase2c`: VRAM 差分 **`0 B`**, エラー `0`
- Optimizer ゴールデン 75 ファイル: **`drift: 0`**
