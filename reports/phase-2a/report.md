# Phase 2A 完了レポート — カメラ操作感・ナビゲーション完成

- **対象ブランチ**: `feat/phase-2a-camera-navigation` → `main`
- **設計契約**: [`docs/phase-2a-contract.md`](../../docs/phase-2a-contract.md)（Rev.2 + `lostpointercapture` 改訂済）
- **計測環境**: Windows 11 / Chrome Headless WebGPU / NVIDIA Blackwell (RTX 5060 Ti, `?limits=default`, 本番 `vite preview`)

---

## 1. 実装サマリ

1. **ピボット基準オービット & カーソル方向ズーム（`Camera64` 厳密 `f64`）**
   - `orbitAround(pivot, dx, dy, rebase)`：旧基底 `(r, u, b)` からクランプ済 `(yaw2, pitch2)` 新基底への厳密変換 `M = Rot(yaw2, pitch2) * Rot(yaw, pitch)^T` を採用（ロールゼロ・`atan2` 逆算なし・極点ドリフトゼロ・`1e7 m` 巨大座標でも再ピック誤差 **`3.7e-8 m`**）。
   - `zoomToward(point, delta)` & `zoomWithOptions(delta, pivot, screen, aspect)`：`s = clampedNewDist / d` を位置・ターゲット双方へ適用し、有効ピボット → カーソルレイ平面交点 → 従来中心ズームの順にフォールバック（背後ピボットでの逆走を完全防止）。
   - `PivotSessionController`（DOM 非依存）：single-flight ナビゲーションピック（最大 1 本・ドラッグ開始ピックはレート制限免除・100 ms バッファ＆セッション固定・200 ms ホイールジェスチャ・`onPick` へ絶対非波及）。
2. **WASD / QE フライ移動 & Unity 風一人称ルック（Worker 駆動・オンデマンド rAF 完全整合）**
   - `W/S`（前後）・`A/D`（左右）・`Q/E`（ワールド -Y/+Y 上下）・`Shift`（3×）・`Alt`（0.25×、移動中 `preventDefault`）で `f64` 平行移動（速度は `clamp(distance * 0.6, 0.02, 5000)` m/s で小物体〜数 km 街区へ自動適応、`MoveClock` で `dt <= 0.05 s` クランプ）。
   - `render(now)` 冒頭（`beginFrame` 前）で `tickMove(now)` を実行し、`schedule()` で `animator.active || moveActive` の間だけ rAF 駆動（`setContinuous` 不使用）。キー解放後は **`187.8 ms` で `idle`**、**`436.1 ms` で `submitsPerSec = 0`** へ完全停止。
   - **Unity 風フライルック**：WASD/QE 押下中のドラッグでカメラ位置固定のグラブ首振り回転（`cameraLook`、`lookError = 0`）。
   - `MoveKeyState`（DOM 非依存）：`keydown` のみテキスト入力／修飾キーフィルタ、`keyup` は常時解放、`Meta/Ctrl/blur/hidden/pagehide`/異常 `lostpointercapture` で確実にゼロ復帰（キー張り付きゼロ）。
3. **ダブルクリック／ダブルタップ地点フォーカス & マルチタッチ**
   - `cameraFocusPoint`：実距離 `L = |P - position|` 基準で対象へ滑らか接近（後方へ退かない）。
   - `GestureTracker`（DOM 非依存）：左・中（`mousedown`/`auxclick` `preventDefault`）・右ドラッグ、1 本指オービット・単発タッチタップピック、2 本指同時ピンチ＆パン、`1→2` / `2→1` ジャンプ防止、タッチダブルタップ（`< 300 ms, < 16 px`）。
   - 画面下部中央に折りたたみ式 `? Controls` ショートカット案内を配置（`z-index: 4`、初期閉・ゼロ毎フレーム `setState`・ASCII 安全 UTF-8）。

---

## 2. 実画面スクリーンショット（本番 `vite preview` + 実 CDP 入力検証）

### (1) 初期表示（`? Controls` ボタン可視・VRAM `278,947,600 B`・`scene-texture = 4 B`）
![Controls Help Visible](./01-controls-help-visible.png)

### (2) 実 CDP `KeyW` + 右ドラッグ首振り → マウス解放後も継続飛行（`+3.153 m`）→ `idle / 0.0 submits/s` + ヘルプ展開
![WASD Look & Help Expanded](./02-wasd-look-and-help-expanded.png)

### (3) 実 CDP ダブルクリックで 3DGS 表面へ滑らかフォーカス（`15.00 m → 1.99 m`、`errors = 0`）
![Double-click Focus Close-up](./03-dblclick-focus-closeup.png)

---

## 3. Claude Opus 5.5 (`xhigh`) 設計レビュー & コードレビュー結果

- **設計レビュー（Rev.1 → Rev.2）**：Critical 6 / Important 8 を全件反映（`beginFrame` 前 `tickMove`、`orbitAround` 厳密基底変換、`zoomToward` カーソルレイ、`keydown` 限定フィルタ、バインディング統一、`L` 基準フォーカス、`createViewer` 配線、DOM 非依存ステートマシン）。
- **コードレビュー（実装後）**：Critical 1 / Important 3 / Nice-to-have 8 を検出し、全 Critical・Important＋主要 N 項目を修正完了（一時的に Codex 5h 枠リセット待ちのため Claude ワーカーへ切替実行）：
  - **C1**：正常 `pointerup` 直後の `lostpointercapture` が WASD 飛行を止めていた問題を「異常キャプチャ喪失時（`pointers.has(id)` 残存時）のみクリア」へ修正し、実 CDP 検証（`continuedFlightAfterReleaseM = 3.153 m`）で修正を実証。
  - **I1**：タッチ単発タップでもピン／計測モードのピック（`click`）を発行するよう `GestureTracker` & `Viewport.tsx` を修正。
  - **I2**：`.navigation-help` が開いた `ControlPanel` の下に隠れていた問題を `z-index: 4`・下部中央（狭幅時は HUD 上方）配置へ修正。
  - **I3 / N1 / N6**：WASD・R・フォーカス時のホイールピボット無効化と UI キー状態同期、スライダー操作後も WASD が効くよう `isInputFocused` をテキスト入力限定へ修正。
  - **N2 / N4 / N8**：ドラッグ開始ピックの 150 ms 制限免除、`reducer.ts` の移動軸 `[-1, 1]` / 倍率 `(0, 20]` 検証、`MoveClock` 抽出＋単体テスト 6 件追加（計 142 件）。

---

## 4. 検証結果サマリ

| チェック項目 | 結果 |
|---|---|
| `npm run typecheck` (`core` + `web`) | **PASS**（0 errors） |
| `npm run build` (`tsc --noEmit && vite build`) | **PASS**（1.37 s） |
| `npm test` (Vitest) | **PASS**（22 ファイル / **142/142 tests**） |
| `npm run lint` (AST コア境界) | **PASS**（76 ファイル） |
| `CORE_SMOKE_MODES=phase2a` Chrome WebGPU スモーク | **PASS**（メッシュ/点群/3DGS/`1e7 m` ジッター再ピック誤差 `1.9e-8〜6.6e-7 m`、`lookError = 0`、WASD `idle 187.8 ms` / `submits=0 436.1 ms`、12M SOG フライ 13 切替、`rtAllocationDelta = 0`、VRAM Phase 1C と完全一致 `278,947,600 B`、`scene-texture = 4 B`、`uncapturedErrors = 0`） |
| 本番 `vite preview` 実 CDP 入力検証 | **PASS**（`KeyW` + 右ドラッグ首振り解放後の継続飛行 `3.153 m` → `idle / 0 submits/s`、ダブルクリック `15.00 m → 1.99 m`、エラー 0） |

詳細 JSON: [`capture-summary.json`](./capture-summary.json)
