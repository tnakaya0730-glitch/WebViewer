# Phase 2A（カメラ操作感・ナビゲーション完成）設計仕様 & インターフェース契約（Rev.2 — Claude 設計レビュー全件反映済）

> 本ドキュメントは **Phase 2A（ビューア操作感の完成：ピボット基準オービット＆ズーム・WASD/QE フライ移動・一人称ルック・ダブルクリック地点フォーカス・マルチタッチ対応）** の確定設計および `@webviewer/core` ↔ `apps/web` 契約です。
> Rev.1 に対する Claude Opus 5.5 (`xhigh`) 設計レビュー（Critical 6 / Important 8 / 10 項目チェックリスト）をすべて反映しています。
> GPU バッファ／シェーダ追加ゼロ（定常・アイドル・ベンチマーク時のフレームコスト・VRAM は Phase 1C と完全同一、ナビゲーション用ピックは single-flight かつ `<= ~7/s` に制限）。

---

## 1. 確定操作バインディング表（C5, I5, I7, N5）

| 操作 | 条件 | コマンド / 動作 | 符号規約（`dx > 0` 右移動 / `dy > 0` 下移動） |
|---|---|---|---|
| **左ドラッグ** | 通常（移動キー非押下、Shift 非押下） | `pointerOrbit(dx, dy, pivot?)` | グラブ回転：`yaw -= dx * 0.005`, `pitch += dy * 0.005`（対象がカーソルに追従） |
| **Shift + 左ドラッグ** | 移動キー非押下 | `pointerPan(dx, dy)` | グラブ平行移動（画面上の対象がカーソルに追従） |
| **右ドラッグ / 中ドラッグ** | 移動キー非押下 | `pointerPan(dx, dy)`（中ボタンは `mousedown` / `auxclick` で `preventDefault`） | 同上 |
| **右ドラッグ / 左ドラッグ** | **WASD/QE 移動キー押下中**（Unity 風フライ操縦） | `cameraLook(dx, dy, viewportHeightCss)` | グラブ首振り：`yaw += dx * k`, `pitch -= dy * k`, `k = fovY / max(1, cssHeight)` |
| **ホイール** | 常時 | `pointerZoom(delta, pivot?, screen?)` | `delta > 0` でズームアウト、`delta < 0` でズームイン |
| **ダブルクリック / ダブルタップ** | `navigate` モード（タッチは `pointerup` 間隔 `< 300 ms` & `< 16 px` で検出） | `pick(u, v)` → ヒット時 `cameraFocusPoint(point)`（350 ms 補間） | ミス時は移動なし（視点リセットは `R` キーまたは Reset ボタン — 挙動変更を明記） |
| **`W / S`**（`KeyW / KeyS`） | キー入力（入力欄非フォーカス時 `keydown`） | `setCameraMoveInput` 前後 | `W = +1`（視線前方 `-row2`）、`S = -1`（後方 `+row2`） |
| **`A / D`**（`KeyA / KeyD`） | 同上 | `setCameraMoveInput` 左右 | `D = +1`（カメラ右 `+row0`）、`A = -1`（左 `-row0`） |
| **`Q / E`**（`KeyQ / KeyE`） | 同上 | `setCameraMoveInput` 上下 | **`E = +1`（ワールド +Y 上昇）、`Q = -1`（ワールド -Y 下降）** |
| **`Shift / Alt`** | 移動キー併用時 | `speedMultiplier` | `Shift = 3.0`（高速）、`Alt = 0.25`（低速、移動中は `Alt` `keydown/keyup` を `preventDefault`） |
| **`R`**（`KeyR`） | 入力欄非フォーカス時 `keydown` | `cameraReset` | 初期視点へリセット |
| **1 本指ドラッグ** | タッチ | `pointerOrbit`（開始点ピックピボット） | 左ドラッグと同一 |
| **2 本指ピンチ＋ドラッグ** | タッチ（3 本目以降は無視） | ピンチ `delta = -1000 * ln(dist / prevDist)` + 中点 `pointerPan(mdx, mdy)` | 中点基準の同時ズーム＆パン（`1→2` はオービット破棄、`2→1` は基準点再同期・ピボット非継承・4px 閾値再適用） |

- ※「独立したフライモードトグル」は設けず、**WASD/QE 押下中のドラッグ = 一人称ルック（`cameraLook`）** に統一する（`Shift+W` 押下中の左ドラッグがパンへ誤爆する矛盾も完全解消）。

---

## 2. `Camera64` 厳密 `f64` 数式契約（C2, C3, I2, I3, I5, I6）

座標系は y-up RUB 右手系（`view` の各行：`row0 = right = [cy, 0, -sy]`、`row1 = up = [-sy*sp, cp, -cy*sp]`、`row2 = back = [sy*cp, sp, cy*cp]`、`forward = -row2`）。

### 2.1 `isValidPivot(pivot)` & ピボットリベース（C3, I2）
- 有限値 3 成分であり、カメラ基準前方深度 `forwardDepth = dot(pivot - position, forward) > 2 * this.near` であること。無効・背後・カメラ同位置の場合はフォールバックへ落とす。
- **`rebaseDistance(depth: number)`（I2）**：有効なピボット獲得時に `d = clamp(depth, MinDistance, MaxDistance)` として `target = position + forward * d`・`distance = d` に再基準化してもよい（カメラのワールド位置・向きが完全に不変なため視覚ジャンプ 0、かつパン速度・WASD 速度・`near` が対象表面までの距離に自動一致）。

### 2.2 `orbitAround(pivot, dx, dy)`（C2 — 厳密基底変換、極点ドリフトゼロ）
- `pivot` が無効なら既存の `orbit(dx, dy)` へフォールバック。
- `yaw2 = yaw - dx * 0.005`、`pitch2 = clamp(pitch + dy * 0.005, -MaxPitch, MaxPitch)`（**クランプ後の `pitch2` を使用**）。
- 旧基底 `(r, u, b)`（現在の `view` 行）と新基底 `(r2, u2, b2)`（`yaw2, pitch2` から構築）を用い、相対ベクトル `v = target - pivot` を旧基底へ射影 `(vx, vy, vz) = (dot(v, r), dot(v, u), dot(v, b))` し、新基底で復元：`target2 = pivot + vx * r2 + vy * u2 + vz * b2`。
- `this.target.set(target2); this.setOrbit(yaw2, pitch2, this.distance);`（`atan2` による逆算は一切行わない。`orbitAround(target, dx, dy) === orbit(dx, dy)` を単体テストで検証）。
- これにより `M = Rot(yaw2, pitch2) * Rot(yaw, pitch)^T` がロールゼロ・`position === target + d * back` 不変条件・ピボットのビュー空間座標完全一致（`1e7 m` オフセットでもドリフト `~3e-9 m`）を保証する。

### 2.3 `zoomToward(point, delta)` & カーソルレイ・フォールバック（C3）
- `newDist = clamp(distance * Math.exp(delta * 0.001), MinDistance, MaxDistance)`、`s = newDist / distance`。
- 有効な `point` がある場合：`target2 = point + s * (target - point)`、`this.target.set(target2); this.setOrbit(yaw, pitch, newDist)`（`s` を両点共通で使うため `position === target + d * back` と `point` の画面位置不変が厳密成立）。
- `pointerZoom` 解決優先順位：
  1. `pivot` が指定かつ `isValidPivot(pivot)` → `zoomToward(pivot, delta)`
  2. `screen: { u, v }` が指定 → カーソルレイと前方深度 `distance` 平面の交点 `P_ray = position + forward * distance + right * ((2*u - 1) * distance * tanHalfFovY * aspect) + up * ((1 - 2*v) * distance * tanHalfFovY)` を求めて `zoomToward(P_ray, delta)`（同一レイ上なので後からピック点へ切り替わってもジャンプ・横滑りゼロ！）
  3. いずれもなし → 既存 `zoom(delta)`（後方互換）。

### 2.4 `moveLocal(forwardM, rightM, upM)` & `look(dx, dy, viewportHeightCss)`（I5, I6）
- `moveLocal`: `delta = forward * forwardM + right * rightM + [0, 1, 0] * upM` を `f64` で `target` に加算し `setOrbit(yaw, pitch, distance)`（`distance` 保存）。
- 移動速度式：`baseSpeed = clamp(distance * 0.6, 0.02, 5000)` m/s（下限 `0.02 m/s` で `< 0.5 m` の小物体も精密操作可能）。`dtSec = Math.min(0.05, Math.max(0, (now - lastMoveAt) / 1000))`（20 fps 未満では大ジャンプ防止のため 50 ms でクランプ）。
- `look`: `k = fovYRad / Math.max(1, viewportHeightCss)`、`yaw2 = yaw + dx * k`、`pitch2 = clamp(pitch - dy * k, -MaxPitch, MaxPitch)`。現在の `position` を `f64` で退避し、新 `back2` から `target2 = savedPos - distance * back2` を設定して `setOrbit(yaw2, pitch2, distance)`（カメラ位置を ULP 精度で固定）。

### 2.5 `focusPointSnapshot(point, distanceOverride?)`（I3）
- コマンド時点のカメラ実距離 **`L = |point - position|`** を基準にする（軌道 `distance` ではない！）。
- `newDist = distanceOverride !== undefined ? clamp(distanceOverride, MinDistance, MaxDistance) : clamp(Math.min(L, Math.max(0.5, 0.35 * L)), MinDistance, MaxDistance)`（対象より後方へ絶対に退かない）。
- 現在の `yaw / pitch` を維持して `target = point, distance = newDist` のスナップショットを返し、`CameraAnimator.start`（既定 `durationMs = 350`）で補間する。

---

## 3. Worker 移動ループ・ピボットセッション・コマンド配線（C1, C4, C6, I1, I4）

### 3.1 移動ドライバ & オンデマンド `RenderScheduler`（C1, I4）
- **`renderEngine.ts`**：
  - `render(now)` の冒頭（`animator.tick(now)` の隣、`scheduler.beginFrame(now)` の**前**）で `tickMove(now)` を呼ぶ。移動があれば `camera.moveLocal(...)` → `publishCamera()` → `scheduler.invalidate('camera', now)`。
  - `schedule()` の条件を `if ((this.animator.active || this.move.active) && now >= blockedUntil) requestFrame();` とする（`setContinuous` は絶対に使わない！）。
  - `lastMoveAt = performance.now()` は **`0 → 非 0` 遷移時のみ** 設定し、`Math.max(0, now - lastMoveAt)` で負の `dt`（rAF タイムスタンプが dispatch 時刻より前になるケース）を防ぐ。
  - `setCameraMoveInput` が全軸 `0` になると `move.active = false` → 強制 rAF 停止 → `settleDelayMs (180 ms)` 後に 1 フレーム `settling` → **`idle`**（`<= 500 ms` で `idle`、`<= 800 ms` で `submitsPerSec === 0`）。
  - **排他ルール（I4）**：`animate()` 開始時（`focusLayer / focusAnnotation / goToBookmark / cameraFlyTo / cameraFocusPoint / addLayer focus`）・ベンチマーク開始時・`dispose()` 時に移動入力を即クリア。`animator.active` 中は `tickMove` をスキップ。非ゼロ移動入力・`cameraLook`・手動ドラッグは進行中の `animator.cancel()` を呼ぶ。ベンチマーク実行中の `setCameraMoveInput` は無視する。

### 3.2 UI 側ピボットセッション（I1）
- ピボット管理は **UI 側ステートマシン（DOM 非依存の純粋モジュールとして実装し Vitest カバレッジ確保）**、エンジン側はステートレスにコマンドの `pivot?` / `screen?` を受理する。
- **Single-flight 規則**：ナビゲーション用 `viewer.pick(u, v)` の同時実行は **最大 1 本**（最新 `(u, v)` へコアレス、4 スロット readback プールを枯渇させない）。ナビゲーションピックの結果は **絶対に `onPick`（ピン/計測/PickInfo）へ渡さない**。
- **ドラッグセッション**：`pointerdown` でピボットピックを発行し、最大 `100 ms` だけオービットデルタをバッファリング（多くは 4px 移動閾値に隠れる）。期限内にヒットすればそのドラッグ中はそのピボットで固定（`rebase` 実行可）、ミス／タイムアウトならドラッグ終了まで `target` 中心に固定（**ドラッグ途中でピボットを切り替えない**）。
- **ホイールジェスチャ**：イベント間隔 `< 200 ms` を同一ジェスチャとし、開始時ピックでピボットをロック。ピック完了前は `screen: { u, v }` レイフォールバックで即ズーム（同一レイ上なのでピック完了後の切替でジャンプゼロ）。カーソルが `> 4 px` 動いたか、非ホイール操作でカメラが動いたらジェスチャピボットを無効化する。

### 3.3 キーボード張り付き完全防止（C4）
- `input / textarea / select / contentEditable` フォーカス中・`Ctrl / Meta` 押下中の無視フィルタは **`keydown` のみに適用**。**`keyup` はターゲットや修飾キーに関わらず必ず解放**する。
- `Meta` / `Control` の `keydown`、`window.blur`、`document.visibilitychange (hidden)`、`window.pagehide`、および**異常な `lostpointercapture`（アクティブ追跡中の `pointerId` が `pointerup`/`pointercancel` を経由せず失われた場合のみ）**時は全移動キーを即クリアして `{ forward: 0, right: 0, up: 0 }` を送信する（正常な `pointerup` 直後に仕様上発火する `lostpointercapture` では移動キーを消さない）。
- `event.code`（`KeyW/A/S/D/Q/E/R`, `ShiftLeft/Right`, `AltLeft/Right`）を使用し日本語 IME / キー配列非依存。`event.repeat` は無視し、状態が変化したときだけ `setCameraMoveInput`（`commandId` なし）を送信する。

### 3.4 コマンド型 & 配線（C6）
```ts
// packages/core/src/api/types.ts
export type ViewerCommand = (
  // 既存コマンド維持 +
  | { type: 'pointerOrbit'; dx: number; dy: number; pivot?: [number, number, number]; rebase?: boolean }
  | { type: 'pointerZoom'; delta: number; pivot?: [number, number, number]; screen?: { u: number; v: number } }
  | { type: 'cameraLook'; dx: number; dy: number; viewportHeightCss?: number }
  | { type: 'setCameraMoveInput'; forward: number; right: number; up: number; speedMultiplier?: number }
  | { type: 'cameraFocusPoint'; commandId?: string; requestId?: string; point: [number, number, number]; distance?: number; durationMs?: number }
) & { commandId?: string };
```
- `packages/core/src/api/reducer.ts`：全 5 コマンドのバリデーション（`pivot` は任意 `vecValid`、`screen` は `[0,1]`、`move` 軸は有限値、`cameraFocusPoint` は `vecValid(point)` & `distance > 0`）を実装。
- `packages/core/src/host/createViewer.ts`（Sol 担当）：`cameraFocusPoint` を `withIds`（`requestId` 自動生成）および拒否時 `onCameraAnimationEnd({ requestId, reason: 'rejected' })` リストへ登録。
- `packages/core/src/host/renderEngine.ts`：`cameraFocusPoint` を `animates` リストへ登録。

---

## 4. テスト・検証計画 & 並列担当境界（I8）

- **DOM 非依存ステートマシン（`packages/core/src/camera/navigationState.ts`、`@webviewer/core` から export）**：
  - `MoveKeyState`（`keydown`/`keyup`/blur/hidden/Meta/repeat 状態遷移）、`GestureTracker`（1 本指・2 本指ピンチ/パン・`1→2` / `2→1` 遷移・ダブルタップ検出）、`PivotSessionController`（single-flight・100 ms バッファ・200 ms ホイールジェスチャ）を純粋 TS として切り出し、Vitest で 100% カバーしつつ `apps/web/src/Viewport.tsx` から直接利用する！
- **Vitest（`packages/core/test/cameraNavigation.test.ts`）**：
  - `orbitAround`（`orbitAround(target, dx, dy) === orbit(dx, dy)`・極点クランプ・`1e7 m` オフセットでピボットビュー座標ドリフト `< 1e-6 m`・`position === target + d * back`）
  - `zoomToward`（`s_eff` 不変条件・背後ピボット拒否・`screen` レイフォールバック・`MinDistance / MaxDistance`）
  - `moveLocal` / `look`（RUB 符号・位置精度・`0.02 m/s` 小物体速度）
  - `focusPointSnapshot`（`L` 基準で後退しないこと・`distance` 上書き）
  - `MoveKeyState` / `GestureTracker` / `PivotSessionController` / `reducer` 全ケース。
- **Chrome WebGPU E2E（`packages/core/test/browser/phase2a.mjs`、`smoke.mjs` 既定 `modes` へ登録）**：
  - **正しい画素不変オラクル（I8）**：メッシュ・点群・3DGS 上の任意 `(u, v)` をピックして `P0` を取得 → `pointerOrbit(dx, dy, P0)` および `pointerZoom(delta, P0)` 実行後、**同じ `(u, v)` を再ピック** して得られるワールド座標 `P1` が `P0` と一致（メッシュ/点群 `<= 1e-3 * depth`、3DGS 許容誤差内）することを検証（`jitter` シーン `1e7 m` オフセット含む）。
  - ダブルクリック相当 `cameraFocusPoint` の完了（`onCameraAnimationEnd('completed')`）・`cameraLook` 位置不変性・WASD 連続移動 → キー解放後 **`<= 500 ms` で `idle`・`<= 800 ms` で `submitsPerSec === 0`**。
  - **12M Streamed SOG フライ移動サニティ**：WASD 移動中のページング切替・エラー 0・`rtAllocationCount` 不変。
  - **回帰確認**：Phase 1C と同一シーンで `vram.totalBytes` / `byCategory` 完全一致、`uncapturedErrors === 0`。
- **並列担当境界（厳格分離）**：
  - **Codex Sol（`packages/core/**` のみ）**：`camera64.ts`, `cameraAnimator.ts`, `navigationState.ts`, `types.ts`, `reducer.ts`, `createViewer.ts`, `renderEngine.ts`, `index.ts`, `cameraNavigation.test.ts`, `phase2a.mjs`, `smoke.mjs`。
  - **Codex Luna（`apps/web/**` のみ）**：`Viewport.tsx`（`MoveKeyState` / `GestureTracker` / `PivotSessionController` を接続したマウス・中ドラッグ・WASD/QE・Unity 風フライルック・ダブルクリック/ダブルタップ・マルチタッチ）、控えめな折りたたみ操作ショートカットヘルプ（厳格 UTF-8・ASCII-only）。
