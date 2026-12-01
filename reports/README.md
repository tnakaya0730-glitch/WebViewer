# WebViewer レポート一覧

各フェーズの実装結果・レビュー結果・実画面スクリーンショット・ベンチマーク実測 JSON をこのフォルダに蓄積します。

| フェーズ | レポート | 主な成果物 | ステータス |
|---|---|---|---|
| **Phase 0-A** | [Phase 0-A 完了レポート](./phase-0a/report.md) | WebGPU 最小基盤・Reversed-Z・RTC・Worker RenderHost・ベンチマーク HUD・実画面スクショ 5 枚・ベンチマーク JSON | **完了（main マージ済み）** |
| **Phase 0-B** | [Phase 0-B 完了レポート](./phase-0b/report.md) | 3DGS 前処理・GPU Radix Sort（CPU比 163倍高速）・Early-Z 合成・PLY/SPZ ローダ・実画面スクショ 4 枚・ベンチ 6 条件 | **完了（main マージ済み）** |
| **Phase 0-C** | [Phase 0-C 完了レポート](./phase-0c/report.md) | 1 億点 ADD Octree・COPC 1.0・EDL・5 万パーツ HLOD (`GPURenderBundle` 96.8% 再利用)・3 種同時深度合成・LRU・スクショ 4 枚・ベンチ 4 条件 | **完了（main マージ済み・Phase 0 GO 判定）** |
| **Phase 1A** | [Phase 1A 完了レポート](./phase-1a/report.md) | ベース v0.1（統一レイヤー管理・不透明＋3DGS 統合ピッキング・空間ピン・2 点間計測・ネイティブオーバーレイ・カメラブックマーク・統一 `ViewerAPI`・回帰ゲート通過） | **完了（main マージ済み）** |
| **Phase 1B** | [Phase 1B 完了レポート](./phase-1b/report.md) | 実データローダ強化（`laz-perf` COPC 実 LAZ＋`Blob.slice`・PlayCanvas SOG v2 / Streamed SOG `lod-meta.json`・WebGL2 ビット厳密 WebP・Draco / Meshopt・入れ子 3D Tiles・遅延 `texture_2d_array`・スクショ 3 枚・回帰ベンチ JSON） | **完了（main マージ済み）** |
| **Phase 1C** | [Phase 1C 完了レポート](./phase-1c/report.md) | 描画・ストリーミング基盤完成（1,200 万超 Streamed SOG ページ単位増分ストリーミング・`SubPageAllocator` 8×8,192・原子 LOD 切替＆エポック退職・KTX2 / Basis Universal BC7/ASTC/ETC2 191 層 4 倍 VRAM 効率・共有 4 B ダミー・スクショ 3 枚） | **完了（main マージ済み）** |
| **Phase 2A** | [Phase 2A 完了レポート](./phase-2a/report.md) | カメラ操作感・ナビゲーション完成（厳密 `f64` ピボット回転/ズーム・WASD/QE フライ移動・Unity 風一人称ルック・ダブルクリック/タップ地点フォーカス・マルチタッチ・VRAM 完全不変・スクショ 3 枚） | **完了（main マージ済み）** |
| **Phase 2B** | [Phase 2B 完了レポート](./phase-2b/report.md) | Rust 最適化パイプライン（`tools/optimizer` 純 Rust ライブラリ＆`webviewer-opt` CLI：LAS/LAZ→COPC 1.0 LAZ v3・3DGS PLY→SOG v2 / Streamed SOG・GLB→3D Tiles 1.1 共有テクスチャ＆純 Rust 簡略化・C/C++ 依存ゼロ・Rust→WebGPU 3 種同時 E2E 実証・スクショ 2 枚） | **完了（main マージ済み）** |
| **Phase 2C** | [Phase 2C 完了レポート](./phase-2c/report.md) | Tauri v2 デスクトップ GUI（`apps/desktop`：`desktop-runtime` 並列 Range ローカルサーバ＆`optimizer-core` 直結ジョブ管理・`replaceLayerSource` 0 フリッカー／VRAM 0 B 差分原子的差し替え・公式 PLATEAU `CESIUM_RTC` ネイティブ対応・実データ東京ツイン 243 万点＋315 棟検証・スクショ 4 枚） | **完了（main マージ済み）** |
| **ADR 0004** | [1.13 億点東京ツイン & 無制限 Out-of-Core COPC レポート](./tokyo-113m/report.md) | 10 億点〜無制限 Out-of-Core COPC 1.0 ビルダー（ピーク RAM 326.5 MiB・多階層 EPT Hierarchy EVLR・4 GiB 超対応）・フロントエンド遅延 Hierarchy 展開＆25 万ノード LRU 折りたたみ・実データ地理院 1.13 億点＋PLATEAU 3 アングル画質検証 | **完了（main マージ済み）** |
| **実データ 3DGS** | [5.17 億 splats 実データ 3DGS 検証＆最適化レポート](./real-3dgs/report.md) | Streamed SOG 粗ルート統合（208→47）・4,096 点サブページ細粒度化・静止カメラ振動バグ根絶・優先度＆穴埋め予算再配分・`environment: null` 対応・5.17 億 / 2.12 億 / 6,900 万 splats 実画面スクショ 3 枚 | **完了（main マージ済み）** |
| **ADR 0005** | [Out-of-Core 3DGS SOG & モーメント整合マージレポート](./adr-0005/report.md) | 固定メモリ Out-of-Core Streamed SOG ビルダー（`SogMemoryPlan`・純 Rust・C/C++ ゼロ）・結合則モーメント整合 Gaussian Merge（2D 投影面積＋Beer-Lambert 光学深度保存＋Jacobi 固有値分解）・実データ 1,000 万 splats Big Sur 12.18s / 366.8 MiB RAM・`merge` vs `subsample` 実画面比較 4 枚 | **完了（main マージ済み）** |
