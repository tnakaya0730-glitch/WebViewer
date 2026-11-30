# webviewer-opt

Pure-Rust optimization pipelines for WebViewer (`docs/phase-2b-contract.md`, Rev.2).

| Command | Input | Output |
|---|---|---|
| `webviewer-opt copc in.laz -o out.copc.laz` | LAS/LAZ 1.2-1.4, PDRF 0-3 / 6-8 (+ Extra Bytes) | COPC 1.0, LAZ v3 layered chunks |
| `webviewer-opt sog in.ply -o out.sog` | binary little-endian 3DGS PLY (SH 0-3) | SOG v2 Store-only ZIP |
| `webviewer-opt sog in.ply -o out_dir --mode streamed` | same | Streamed SOG (`lod-meta.json` v1, hierarchical REPLACE) |
| `webviewer-opt tiles in.glb -o tiles_dir [--nested]` | GLB (no Draco/Meshopt/skins) | 3D Tiles 1.1 (`tileset.json`, Y-up GLB tiles) |
| `webviewer-opt inspect <path>` | any of the above | JSON summary |
| `webviewer-opt auto <input> -o <output>` | by extension | the matching pipeline |

* `--progress json` streams NDJSON progress events (`type: "progress"`, `schemaVersion: 1`, <= 10 Hz) to stderr.
* The final `OptimizeReport` (or an error document) is printed as JSON on stdout.
* Outputs are written to `<out>.partial` / `<out>.partial-<pid>` and renamed into place; `--force` replaces an existing output.
* Exit codes: `0` ok, `1` failure, `2` unsupported/invalid/too-large input, `3` output exists, `130` cancelled (Ctrl-C).

## Development

```sh
cargo test --workspace                                   # unit + integration tests
cargo clippy --workspace --all-targets -- -D warnings
cargo tree --workspace -e normal,build --format "{p} {l}"  # no cc / cmake / *-sys crates
```

The COPC tests cross-check every generated LAZ chunk against the exact `laz-perf@0.0.7`
WASM decoder in the repository's `node_modules` (`scripts/lazperf-decode.cjs`). They are skipped
when Node or `node_modules/laz-perf` is missing unless `WEBVIEWER_REQUIRE_NODE=1` is set.
