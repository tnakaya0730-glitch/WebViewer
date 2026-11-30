# WebViewer レポート一覧

各フェーズの実装結果・レビュー結果・実画面スクリーンショット・ベンチマーク実測 JSON をこのフォルダに蓄積します。

| フェーズ | レポート | 主な成果物 | ステータス |
|---|---|---|---|
| **Phase 0-A** | [Phase 0-A 完了レポート](./phase-0a/report.md) | WebGPU 最小基盤・Reversed-Z・RTC・Worker RenderHost・ベンチマーク HUD・実画面スクショ 5 枚・ベンチマーク JSON | **完了（main マージ済み）** |
| **Phase 0-B** | [Phase 0-B 完了レポート](./phase-0b/report.md) | 3DGS 前処理・GPU Radix Sort（CPU比 163倍高速）・Early-Z 合成・PLY/SPZ ローダ・実画面スクショ 4 枚・ベンチ 6 条件 | **完了（main マージ済み）** |
| **Phase 0-C** | [Phase 0-C 完了レポート](./phase-0c/report.md) | 1 億点 ADD Octree・COPC 1.0・EDL・5 万パーツ HLOD (`GPURenderBundle` 96.8% 再利用)・3 種同時深度合成・LRU・スクショ 4 枚・ベンチ 4 条件 | **完了（main マージ済み・Phase 0 GO 判定）** |
| **Phase 1A** | [Phase 1A 完了レポート](./phase-1a/report.md) | ベース v0.1（統一レイヤー管理・不透明＋3DGS 統合ピッキング・空間ピン・2 点間計測・ネイティブオーバーレイ・カメラブックマーク・統一 `ViewerAPI`・回帰ゲート通過） | **完了（main マージ済み）** |
| **Phase 1B** | （予定）`./phase-1b/report.md` | 実データローダ強化（COPC 実 LAZ デコード・Streamed `.sog` 多段 LOD・Draco / KTX2 / PLATEAU 実データ対応） | 次フェーズ |
