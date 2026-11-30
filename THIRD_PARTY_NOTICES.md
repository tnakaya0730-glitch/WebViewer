# Third-Party Notices

This project redistributes or bundles the following third-party open-source components under permissive licenses (MIT / Apache-2.0):

## 1. laz-perf (`0.0.7`)
- Source: https://github.com/hobuinc/laz-perf
- License: Apache License 2.0 (`Apache-2.0`)
- Usage: LAZ compressed point cloud chunk decoding inside WebAssembly (`decode.worker`).

## 2. Google Draco glTF Browser Decoder (`1.5.7`)
- Source: https://github.com/google/draco (official browser release `draco_wasm_wrapper_gltf.js` / `draco_decoder_gltf.wasm`)
- License: Apache License 2.0 (`Apache-2.0`)
- Full license text: `packages/core/vendor/draco/LICENSE`
- Usage: `KHR_draco_mesh_compression` decoding inside WebAssembly (`decode.worker`).

## 3. meshoptimizer (`1.3.0`)
- Source: https://github.com/zeux/meshoptimizer
- License: MIT License (`MIT`)
- Usage: `EXT_meshopt_compression` / `KHR_meshopt_compression` decoding inside WebAssembly (`decode.worker`).

---

Licensed under the Apache License, Version 2.0 (the "License"); you may not use the Apache-2.0 components except in compliance with the License. You may obtain a copy of the License at:

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.
