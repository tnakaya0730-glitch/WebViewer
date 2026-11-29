# Phase 0-A インターフェース契約（`@webviewer/core` ↔ `apps/web`）

> 本ドキュメントは Phase 0-A の並列実装（Codex Sol: `packages/core` / Codex Luna: root + `apps/web`）でファイル競合・型不整合を防ぐための単一契約です。
> 両ワーカーは本契約に厳密に準拠してください。

---

## 1. ワークスペース & パッケージ名・依存バージョン

- パッケージマネージャ：**npm workspaces**（Node v24 / npm 11）
- ルート `package.json`: `"workspaces": ["packages/*", "apps/*"]`
- パッケージ名：
  - `packages/core` → `"name": "@webviewer/core"`
  - `apps/web` → `"name": "@webviewer/web"`
- 共通スクリプト（ルート `package.json`）：
  - `npm run dev`（`apps/web` Vite dev server）
  - `npm run build`（`@webviewer/core` → `@webviewer/web` ビルド）
  - `npm run typecheck`（全パッケージ `tsc --noEmit`）
  - `npm test`（`@webviewer/core` Vitest 実行）
  - `npm run lint`（`packages/core` の DOM/React import 禁止チェック含む）
- 推奨依存パッケージ（バージョン統一）：
  - `packages/core`: `wgpu-matrix` (`^3.4.0`), devDependencies: `typescript` (`^5.7.0`), `@webgpu/types` (`^0.1.51`), `vitest` (`^3.0.0`)
  - `apps/web`: `react` (`^19.0.0`), `react-dom` (`^19.0.0`), `@webviewer/core` (`*`), devDependencies: `@types/react` (`^19.0.0`), `@types/react-dom` (`^19.0.0`), `@vitejs/plugin-react` (`^4.3.0`), `vite` (`^6.0.0`), `typescript` (`^5.7.0`)

---

## 2. `@webviewer/core` 公開エクスポート契約（`packages/core/src/index.ts`）

### 2.1 型定義（ADR-0001〜0003 契約型 ＋ Phase 0-A 実行型）

```ts
export type RenderHostMode = 'worker' | 'main';
export type LimitsMode = 'adapter' | 'default';
export type PowerPreferenceMode = 'low' | 'high';
export type QualityPreset = 'performance' | 'balanced' | 'quality';
export type SchedulerState = 'idle' | 'interacting' | 'settling' | 'continuous';
export type SceneMode = 'boxes' | 'points' | 'jitter' | 'zfight';

export interface ViewerInitOptions {
  canvas: HTMLCanvasElement;
  hostMode?: RenderHostMode;          // default: 'worker' (auto-fallback to 'main' if unsupported)
  limitsMode?: LimitsMode;            // default: 'adapter'
  powerPreference?: PowerPreferenceMode; // default: 'low' (iGPU優先で検証)
  initialScene?: SceneMode;           // default: 'points'
  initialPointCount?: number;         // default: 1_000_000 (range 100_000 .. 5_000_000)
  initialBoxCount?: number;           // default: 20_000 (range 10_000 .. 50_000)
  initialScale?: number;              // default: 0.75 (0.5 | 0.67 | 0.75 | 1.0)
  continuous?: boolean;               // default: false
}

export interface ViewerSettings {
  preset: QualityPreset;
  interactingScale: number;           // 0.5 | 0.67 | 0.75 | 1.0
  settledScale: number;               // default 1.0
  dynamicScaleEnabled: boolean;
  continuous: boolean;
  scene: SceneMode;
  pointCount: number;                 // 100_000 .. 5_000_000
  pointSizePx: number;                // 1 .. 8
  boxCount: number;                   // 10_000 .. 50_000
  useRtc: boolean;                    // true = RTC(f64->f32), false = naive f32 (for jitter demo)
  jitterOffsetMeters: 100_000 | 10_000_000; // 1e5 (visible jitter) or 1e7 (collapse), default 1e7
}

export interface CapabilityReport {
  supported: boolean;
  reason?: string;
  hostModeRequested: RenderHostMode;
  hostModeActual: RenderHostMode;
  limitsMode: LimitsMode;
  powerPreference: PowerPreferenceMode;
  isFallbackAdapter: boolean;
  crossOriginIsolated: boolean;
  userAgent: string;
  adapterInfo: Record<string, string | number | boolean | undefined>;
  requestedFeatures: string[];
  enabledFeatures: string[];
  limits: Record<string, number>;
  timestampQuerySupported: boolean;
  preferredCanvasFormat: string;
}

export interface PassTimingMs {
  name: 'scene' | 'upscale' | 'overlay';
  gpuMs: number | null;               // null when timestamp-query unavailable
}

export interface VramBreakdown {
  totalBytes: number;
  byCategory: Record<string, number>;
}

export interface FrameTelemetry {
  timestamp: number;
  schedulerState: SchedulerState;
  submitsPerSec: number;
  cpuEncodeMs: number;
  rafIntervalMs: number;
  gpuTotalMs: number | null;
  submitLatencyMs: number | null;     // fallback metric when timestamp-query N/A
  passes: PassTimingMs[];
  frameTimeStats: {
    sampleCount: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    over33msCount: number;
    recentMs: number[];               // ring slice for sparkline (up to 120 samples)
  };
  counts: {
    drawCalls: number;
    vertices: number;
    instances: number;
    points: number;
  };
  resolution: {
    canvasWidth: number;
    canvasHeight: number;
    internalWidth: number;
    internalHeight: number;
    activeScale: number;
    rtAllocationCount: number;        // MUST NOT increase on scale change
  };
  vram: VramBreakdown;
  jsHeapBytes: number | null;
  uncapturedErrorCount: number;
  lastError: string | null;
  shaderDiagnostics: string[];
  deviceLostCount: number;
  recoveredCount: number;
}

export interface BenchmarkConfig {
  name: 'orbit';
  scene: SceneMode;
  pointCount: number;
  boxCount: number;
  scale: number;
  warmupSeconds: number;              // default 3
  durationSeconds: number;            // default 20
}

export interface BenchmarkResult {
  config: BenchmarkConfig;
  settings: ViewerSettings;
  resolution: {
    canvasWidth: number;
    canvasHeight: number;
    internalWidth: number;
    internalHeight: number;
    dpr: number;
  };
  environment: CapabilityReport;
  startedAt: string;
  finishedAt: string;
  totalFrames: number;
  frameTimeMs: {
    p50: number;
    p95: number;
    p99: number;
    mean: number;
    over33msCount: number;
  };
  passGpuMs: Record<string, { p50: number | null; p95: number | null }>;
  uncapturedErrorCount: number;
  rtAllocationCount: number;
  rtAllocationDelta: number;
  deviceLostDuringRun: boolean;
  vramPeakBytes: number;
  hiddenDuringRun?: boolean;          // populated by web layer via visibilitychange
  longTaskSupported?: boolean;        // populated by web layer
  longTaskCount?: number | null;      // null when longtask observer unsupported
  jsHeapBytes?: number | null;        // populated by web layer (measureUserAgentSpecificMemory / fallback)
}

export type ViewerCommand =
  | { type: 'setSettings'; patch: Partial<ViewerSettings> }
  | { type: 'resize'; width: number; height: number; dpr: number }
  | { type: 'pointerOrbit'; dx: number; dy: number }
  | { type: 'pointerPan'; dx: number; dy: number }
  | { type: 'pointerZoom'; delta: number }
  | { type: 'cameraReset' }
  | { type: 'cameraFocusAabb'; min: [number, number, number]; max: [number, number, number] }
  | { type: 'destroyDeviceForTest' }
  | { type: 'startBenchmark'; config: BenchmarkConfig }
  | { type: 'cancelBenchmark' };

export interface ViewerController {
  readonly capabilities: CapabilityReport;
  dispatch(command: ViewerCommand): void;
  getSettings(): ViewerSettings;
  getLatestTelemetry(): FrameTelemetry | null;
  onTelemetry(listener: (telemetry: FrameTelemetry) => void): () => void;
  onBenchmarkComplete(listener: (result: BenchmarkResult) => void): () => void;
  onCapabilities(listener: (capabilities: CapabilityReport) => void): () => void;
  onFatal(listener: (reason: string) => void): () => void;
  dispose(): void;
}

export function createViewer(options: ViewerInitOptions): Promise<ViewerController>;
```

### 2.2 追加エクスポート（ADR 契約型・テスト可能な純粋関数）
- `packages/core/src/contracts/` から ADR-0001 (`ArenaDescriptor`, `PageSlot`, `ChunkDescriptor`, `PageTableEntry`), ADR-0002 (`SplatStreamA`, `SplatStreamB`, `SplatLayoutConstants`, `SplatFillStats`), ADR-0003 (`ChunkTransform64`, `VerticalDatumMeta`, `DepthContractConstants`) を型/定数エクスポートする。
- `Camera64`, `computeCameraRelativeMatrix`, `createReversedZPerspective`, `unprojectReversedZ`, `RollingStats`, `RenderScheduler` を名前付きエクスポートする。

---

## 3. 並列担当境界（厳守）

- **Codex Sol (`packages/core/**`)**：
  - 編集対象：`packages/core/**` のみ。
  - 禁止：ルート `package.json` / `tsconfig.base.json` / `apps/web/**` への変更、ルートでの `npm install` 実行。
  - `packages/core` 内は DOM / React を import しないこと（`createViewer` の `host/` エントリのみ `HTMLCanvasElement` 型をオプション受け取り＋`Worker`/`OffscreenCanvas` ブリッジとして許可し、それ以外のコア全モジュールは完全DOM非依存とする）。
- **Codex Luna (`apps/web/**` ＋ ルート設定)**：
  - 編集対象：ルート `package.json`, `tsconfig.base.json`, `.gitignore`, リント設定スクリプト、`apps/web/**` のみ。
  - 禁止：`packages/core/**` への変更、ルートでの `npm install` 実行（統合ステップで実行する）。
  - `apps/web` は上記 `ViewerController` / `createViewer` / 型定義を `@webviewer/core` から import して実装する。
