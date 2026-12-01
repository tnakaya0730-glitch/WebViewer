#!/usr/bin/env node
// Real Tokyo digital-twin sample builder (zero new npm dependencies).
//
//   node scripts/fetch-gsi-plateau.mjs            build samples/tokyo-real/ (downloads are cached in samples/tokyo-real/.cache/)
//   node scripts/fetch-gsi-plateau.mjs --serve    serve samples/tokyo-real/ on http://127.0.0.1:8787 (CORS + CORP + Range)
//
// Output (samples/ is git-ignored):
//   samples/tokyo-real/plateau/tileset.json         trimmed MLIT Project PLATEAU LOD2 textured 3D Tiles 1.0 subset
//   samples/tokyo-real/plateau/data/*.b3dm           real PLATEAU b3dm tiles (CESIUM_RTC moved into the b3dm RTC_CENTER, see below)
//   samples/tokyo-real/gsi-1m-tokyo.copc.laz         GSI DEM1A 1 m elevation + seamless orthophoto colour, COPC 1.0 (PDRF 7)
//   samples/tokyo-real/manifest.json                 provenance, frame, counts, bounds, alignment report, attribution
//   samples/tokyo-real/preview-ortho.png / preview-dem.png
//
// Frame: the point cloud is written in the exact Z-up ENU frame that packages/core/src/mesh/tilesetLoader.ts derives from the
// local tileset root boundingVolume (toSphere(region) -> AABB centre of the ECEF corner set -> enuFromEcef), so both layers
// share one metric frame and line up with zero placement transform.
//
// Options:
//   --center <lon,lat>   AOI centre (default 139.7640,35.6815 = Marunouchi / Otemachi / Tokyo Station west side)
//   --half <m>           AOI half size in metres used to pick PLATEAU leaf tiles by their centre (default 600)
//   --margin <m>         terrain margin around the selected tiles (default 150)
//   --terrain-center <lon,lat>  terrain centre, independent of the PLATEAU selection (defaults to --center)
//   --terrain-half <m>   terrain half size in metres (default extent is the PLATEAU bounds plus --margin)
//   --copc-name <file>   COPC filename in samples/tokyo-real/ (default gsi-1m-tokyo.copc.laz)
//   --memory-budget-mb <MB>    pass an optimizer memory budget in MiB
//   --hierarchy-page-limit <N> pass an optimizer hierarchy page entry limit
//   --skip-plateau       reuse the local tileset.json and its ENU frame
//   --zoom <z>           GSI tile zoom for dem1a_png + seamlessphoto (default 17 = native ~1 m DEM1A grid; 15 is a ~3.9 m overview)
//   --geoid <m>          GSIGEO2011 geoid height added to orthometric DEM heights (default 36.7, Tokyo)
//   --concurrency <n>    parallel downloads (1..8, default 4)
//   --no-preview        skip preview PNGs (also skipped above 16 million pixels)
//   --keep-las           keep the intermediate LAS 1.4 file in .cache/
//   --no-verify          skip the packages/core (vite SSR) load + alignment verification
//   --strip-cesium-rtc   move CESIUM_RTC to RTC_CENTER instead of preserving the original tiles
//   --port <n>           port for --serve (default 8787)

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createDeflate, inflateSync } from 'node:zlib';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const outDir = join(repoRoot, 'samples', 'tokyo-real');
const cacheDir = join(outDir, '.cache');
const optimizerExe = join(repoRoot, 'tools', 'optimizer', 'target', 'release',
  process.platform === 'win32' ? 'webviewer-opt.exe' : 'webviewer-opt');

const PLATEAU = {
  id: '13101_bldg_lod2',
  name: '建築物モデル（千代田区） LOD2 テクスチャ付き',
  ward: '千代田区', wardCode: '13101', year: 2025, lod: 2, texture: true, format: '3D Tiles 1.0 (b3dm)',
  catalogUrl: 'https://api.plateau.reearth.io/datacatalog/plateau-datasets',
  tilesetUrl: 'https://assets.cms.plateau.reearth.io/assets/28/07d0a1-b6be-46ef-bd87-4f0683b5ef6e/13101_chiyoda-ku_pref_2025_citygml_1_op_bldg_3dtiles_13101_chiyoda-ku_lod2/tileset.json',
};
const GSI = 'https://cyberjapandata.gsi.go.jp/xyz';
const USER_AGENT = 'WebViewer-sample-builder/1.0 (local sample dataset; <=8 concurrent requests)';
const DEFAULT_COPC_NAME = 'gsi-1m-tokyo.copc.laz';

// ---------------------------------------------------------------------------------------------------------------- CLI
function parseArgs(argv) {
  const options = { center: [139.7640, 35.6815], half: 600, margin: 150, zoom: 17, geoid: 36.7, concurrency: 4,
    terrainCenter: null, terrainHalf: null, copcName: DEFAULT_COPC_NAME, skipPlateau: false, preview: true,
    memoryBudgetMb: null, hierarchyPageLimit: null, keepLas: false, verify: true, keepCesiumRtc: true, serve: false, port: 8787 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(arg + ' requires a value');
      return value;
    };
    if (arg === '--center') options.center = next().split(',').map(Number);
    else if (arg === '--half') options.half = +next();
    else if (arg === '--margin') options.margin = +next();
    else if (arg === '--terrain-center') options.terrainCenter = next().split(',').map(Number);
    else if (arg === '--terrain-half') options.terrainHalf = +next();
    else if (arg === '--copc-name') options.copcName = next();
    else if (arg === '--memory-budget-mb') options.memoryBudgetMb = +next();
    else if (arg === '--hierarchy-page-limit') options.hierarchyPageLimit = +next();
    else if (arg === '--skip-plateau') options.skipPlateau = true;
    else if (arg === '--no-preview') options.preview = false;
    else if (arg === '--zoom') options.zoom = +next();
    else if (arg === '--geoid') options.geoid = +next();
    else if (arg === '--concurrency') options.concurrency = +next();
    else if (arg === '--keep-las') options.keepLas = true;
    else if (arg === '--no-verify') options.verify = false;
    else if (arg === '--keep-cesium-rtc') options.keepCesiumRtc = true;
    else if (arg === '--strip-cesium-rtc') options.keepCesiumRtc = false;
    else if (arg === '--serve') options.serve = true;
    else if (arg === '--port') options.port = +next();
    else throw new Error('Unknown option ' + arg);
  }
  for (const [name, center] of [['--center', options.center], ['--terrain-center', options.terrainCenter]]) {
    if (center && (center.length !== 2 || !center.every(Number.isFinite))) throw new Error(name + ' expects lon,lat');
  }
  if (options.terrainHalf !== null && !(Number.isFinite(options.terrainHalf) && options.terrainHalf > 0)) {
    throw new Error('--terrain-half must be a positive number of metres');
  }
  const reservedOutput = /^(?:\.cache|plateau|manifest\.json|preview-(?:ortho|dem)\.png)$/i;
  const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  if (/[/\\:*?"<>|]/.test(options.copcName) || /[. ]$/.test(options.copcName) ||
      reservedOutput.test(options.copcName) || windowsDevice.test(options.copcName)) {
    throw new Error('--copc-name expects a filename inside samples/tokyo-real/');
  }
  if (!(Number.isInteger(options.zoom) && options.zoom >= 15 && options.zoom <= 17)) throw new Error('--zoom must be 15..17 (dem1a_png range)');
  if (!(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 8)) {
    throw new Error('--concurrency must be 1..8');
  }
  for (const [flag, value, min, max] of [
    ['--memory-budget-mb', options.memoryBudgetMb, 768, 2 ** 44 - 1],
    ['--hierarchy-page-limit', options.hierarchyPageLimit, 8, 2 ** 26 - 1],
  ]) {
    if (value !== null && !(Number.isInteger(value) && value >= min && value <= max)) {
      throw new Error(`${flag} expects an integer from ${min} to ${max}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------------------------------------- network
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function fetchCached(url, cachePath, { optional = false } = {}) {
  if (existsSync(cachePath)) return readFile(cachePath);
  if (existsSync(cachePath + '.404')) return null;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    } catch (error) {
      if (attempt >= 3) throw new Error(url + ': ' + error.message);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (response.status === 404 && optional) {
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFile(cachePath + '.404', '');
      return null;
    }
    if (!response.ok) {
      if (attempt >= 3 || response.status < 500) throw new Error(url + ': HTTP ' + response.status);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, bytes);
    return bytes;
  }
}

async function pool(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

async function corsProbe(url) {
  const response = await fetch(url, { method: 'GET', headers: { 'User-Agent': USER_AGENT, Origin: 'http://localhost:5173', Range: 'bytes=0-15' } });
  const headers = Object.fromEntries(['access-control-allow-origin', 'access-control-expose-headers', 'cross-origin-resource-policy',
    'accept-ranges', 'content-type', 'cache-control'].map((name) => [name, response.headers.get(name)]));
  await response.body?.cancel().catch(() => {});
  const acao = headers['access-control-allow-origin'];
  return { url, status: response.status, headers,
    coepRequireCorpCompatibleViaFetch: acao === '*' || acao === 'http://localhost:5173',
    note: 'COEP require-corp accepts CORS-mode fetch() responses with Access-Control-Allow-Origin; no Cross-Origin-Resource-Policy ' +
      'header is sent, so only no-cors subresource loads (e.g. <img> without crossorigin) would be blocked.' };
}

// ----------------------------------------------------------------------------- geodesy (mirrors tilesetLoader.ts exactly)
const equatorialRadius = 6_378_137;
const eccentricitySquared = 0.0066943799901413165;
const DEG = Math.PI / 180;

function geodeticToEcef(lon, lat, height) {
  const s = Math.sin(lat), c = Math.cos(lat);
  const n = equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s);
  return [(n + height) * c * Math.cos(lon), (n + height) * c * Math.sin(lon), (n * (1 - eccentricitySquared) + height) * s];
}

function ecefToGeodetic([x, y, z]) {
  const longitude = Math.atan2(y, x), p = Math.hypot(x, y);
  let latitude = Math.atan2(z, p * (1 - eccentricitySquared));
  for (let i = 0; i < 6; i++) {
    const s = Math.sin(latitude);
    latitude = Math.atan2(z + equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s) * eccentricitySquared * s, p);
  }
  const s = Math.sin(latitude);
  const n = equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s);
  return { lon: longitude, lat: latitude, height: p / Math.cos(latitude) - n };
}

const transformPoint = (m, [x, y, z]) => [m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];

function multiply(a, b) {
  const result = new Float64Array(16);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) {
    result[col * 4 + row] += a[k * 4 + row] * b[col * 4 + k];
  }
  return result;
}

/** enuFromEcef() from tilesetLoader.ts, verbatim math (column-major). */
function enuFromEcef(origin) {
  const [x, y, z] = origin;
  const longitude = Math.atan2(y, x), p = Math.hypot(x, y);
  let latitude = Math.atan2(z, p * (1 - eccentricitySquared));
  for (let i = 0; i < 6; i++) {
    const s = Math.sin(latitude);
    latitude = Math.atan2(z + equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s) * eccentricitySquared * s, p);
  }
  const s = Math.sin(latitude), c = Math.cos(latitude), u = Math.sin(longitude), v = Math.cos(longitude);
  const m = new Float64Array([-u, -s * v, c * v, 0, v, -s * u, c * u, 0, 0, c, s, 0, 0, 0, 0, 1]);
  const translation = transformPoint(m, origin);
  m.set(translation.map((entry) => -entry), 12);
  return m;
}

/** Inverse of a rigid ENU matrix (rotation transpose). */
function ecefFromEnu(m) {
  const r = new Float64Array([m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1]);
  const t = transformPoint(r, [m[12], m[13], m[14]]);
  r.set([-t[0], -t[1], -t[2], 1], 12);
  return r;
}

/** toSphere(region).center from tilesetLoader.ts: AABB centre of the ECEF corner set of the region. */
function regionSphereCenter(region) {
  const [west, south, east, north, min, max] = region;
  const end = east < west ? east + 2 * Math.PI : east;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const longitudes = [west, end];
  const latitudes = south < 0 && north > 0 ? [south, 0, north] : [south, north];
  for (let i = Math.ceil(west / (Math.PI / 2)); i * Math.PI / 2 < end; i++) longitudes.push(i * Math.PI / 2);
  for (const lon of longitudes) for (const lat of latitudes) for (const height of [min, max]) {
    const p = geodeticToEcef(lon, lat, height);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  const center = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
  return { center, radius: Math.hypot(hi[0] - center[0], hi[1] - center[1], hi[2] - center[2]) };
}

/** viewerFromZUp from packages/core/src/contracts/coordinates.ts. */
const viewerFromZUp = new Float64Array([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);

// Web-Mercator XYZ helpers (GSI tiles are 256 px).
const pixelX = (lonDeg, z) => (lonDeg + 180) / 360 * 256 * 2 ** z;
const pixelY = (latDeg, z) => { const r = latDeg * DEG; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 256 * 2 ** z; };
const lonOfPixel = (x, z) => x / (256 * 2 ** z) * 360 - 180;
const latOfPixel = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / (256 * 2 ** z)))) / DEG;

// -------------------------------------------------------------------------------------------------------- PNG codec
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function decodePng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Not a PNG');
  let offset = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0, palette = null;
  const idat = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset), kind = bytes.toString('latin1', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (kind === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12]; }
    else if (kind === 'PLTE') palette = data;
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    offset += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (depth !== 8 || !channels || interlace) throw new Error(`Unsupported PNG (depth ${depth}, type ${type}, interlace ${interlace})`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels, out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[row + x - channels] : 0, b = y ? out[prev + x] : 0, c = x >= channels && y ? out[prev + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (filter !== 0) throw new Error('Bad PNG filter ' + filter);
      out[row + x] = value;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    if (type === 2 || type === 6) { rgb[i * 3] = out[i * channels]; rgb[i * 3 + 1] = out[i * channels + 1]; rgb[i * 3 + 2] = out[i * channels + 2]; }
    else if (type === 3) { const p = out[i] * 3; rgb[i * 3] = palette[p]; rgb[i * 3 + 1] = palette[p + 1]; rgb[i * 3 + 2] = palette[p + 2]; }
    else rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = out[i * channels];
  }
  return { width, height, rgb };
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buffer) { let c = 0xFFFFFFFF; for (const byte of buffer) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

async function writePng(path, width, height, scanlines) {
  const chunk = (kind, data) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(kind, 4, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  await pipeline(scanlines, createDeflate(), async function* (compressed) {
    yield PNG_SIGNATURE;
    yield chunk('IHDR', ihdr);
    for await (const data of compressed) yield chunk('IDAT', data);
    yield chunk('IEND', Buffer.alloc(0));
  }, createWriteStream(path));
}

// ------------------------------------------------------------------------------------- baseline JPEG decoder (JFIF)
const ZIGZAG = Int32Array.from([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14,
  21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);
const IDCT = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) table[u * 8 + x] = (u ? 1 : Math.SQRT1_2) * Math.cos((2 * x + 1) * u * Math.PI / 16) / 2;
  return table;
})();

function buildHuffman(counts, symbols) {
  const maxcode = new Int32Array(18).fill(-1), mincode = new Int32Array(17), valptr = new Int32Array(17);
  let code = 0, k = 0;
  for (let length = 1; length <= 16; length++) {
    valptr[length] = k; mincode[length] = code;
    code += counts[length - 1]; k += counts[length - 1];
    maxcode[length] = counts[length - 1] ? code - 1 : -1;
    code <<= 1;
  }
  return { maxcode, mincode, valptr, symbols };
}

function decodeJpeg(bytes) {
  if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) throw new Error('Not a JPEG');
  const quant = [], dcTables = [], acTables = [];
  let frame = null, restartInterval = 0, offset = 2, adobeTransform = null;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xFF) throw new Error('JPEG marker expected at ' + offset);
    const marker = bytes[offset + 1];
    if (marker === 0xFF) { offset++; continue; }
    if (marker === 0xD9) break;
    const length = bytes.readUInt16BE(offset + 2), segment = bytes.subarray(offset + 4, offset + 2 + length);
    if (marker === 0xDB) {
      for (let p = 0; p < segment.length;) {
        const precision = segment[p] >> 4, id = segment[p] & 15, table = new Int32Array(64);
        p++;
        for (let k = 0; k < 64; k++) { table[ZIGZAG[k]] = precision ? segment.readUInt16BE(p + 2 * k) : segment[p + k]; }
        p += precision ? 128 : 64;
        quant[id] = table;
      }
    } else if (marker === 0xC4) {
      for (let p = 0; p < segment.length;) {
        const cls = segment[p] >> 4, id = segment[p] & 15, counts = segment.subarray(p + 1, p + 17);
        const total = counts.reduce((sum, value) => sum + value, 0);
        const table = buildHuffman(counts, segment.subarray(p + 17, p + 17 + total));
        (cls ? acTables : dcTables)[id] = table;
        p += 17 + total;
      }
    } else if (marker === 0xC0 || marker === 0xC1) {
      const height = segment.readUInt16BE(1), width = segment.readUInt16BE(3), count = segment[5];
      const components = [];
      for (let i = 0; i < count; i++) {
        components.push({ id: segment[6 + i * 3], h: segment[7 + i * 3] >> 4, v: segment[7 + i * 3] & 15, tq: segment[8 + i * 3] });
      }
      const hmax = Math.max(...components.map((c) => c.h)), vmax = Math.max(...components.map((c) => c.v));
      const mcusX = Math.ceil(width / (8 * hmax)), mcusY = Math.ceil(height / (8 * vmax));
      for (const c of components) {
        c.blocksX = mcusX * c.h; c.blocksY = mcusY * c.v;
        c.coefficients = new Int32Array(c.blocksX * c.blocksY * 64);
        c.usedX = Math.ceil(Math.ceil(width * c.h / hmax) / 8); c.usedY = Math.ceil(Math.ceil(height * c.v / vmax) / 8);
      }
      frame = { width, height, components, hmax, vmax, mcusX, mcusY };
    } else if (marker >= 0xC2 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      throw new Error('Only baseline JPEG is supported (SOF ' + marker.toString(16) + ')');
    } else if (marker === 0xDD) {
      restartInterval = segment.readUInt16BE(0);
    } else if (marker === 0xEE && segment.toString('latin1', 0, 5) === 'Adobe') {
      adobeTransform = segment[11];
    } else if (marker === 0xDA) {
      const count = segment[0], scan = [];
      for (let i = 0; i < count; i++) {
        const component = frame.components.find((c) => c.id === segment[1 + i * 2]);
        scan.push({ component, dc: dcTables[segment[2 + i * 2] >> 4], ac: acTables[segment[2 + i * 2] & 15] });
      }
      offset = decodeScan(bytes, offset + 2 + length, frame, scan, restartInterval);
      continue;
    }
    offset += 2 + length;
  }
  if (!frame) throw new Error('JPEG has no frame');
  // Dequantise + IDCT into component planes.
  const planes = frame.components.map((c) => {
    const width = c.blocksX * 8, plane = new Uint8ClampedArray(width * c.blocksY * 8), q = quant[c.tq], block = new Float64Array(64), tmp = new Float64Array(64);
    for (let by = 0; by < c.blocksY; by++) for (let bx = 0; bx < c.blocksX; bx++) {
      const base = (by * c.blocksX + bx) * 64;
      for (let i = 0; i < 64; i++) block[i] = c.coefficients[base + i] * q[i];
      for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) {  // rows: tmp[y][u] = sum_v C[v][y] F[v][u]
        let sum = 0;
        for (let v = 0; v < 8; v++) sum += IDCT[v * 8 + y] * block[v * 8 + u];
        tmp[y * 8 + u] = sum;
      }
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let u = 0; u < 8; u++) sum += IDCT[u * 8 + x] * tmp[y * 8 + u];
        plane[(by * 8 + y) * width + bx * 8 + x] = Math.round(sum + 128);
      }
    }
    return { plane, width, c };
  });
  const { width, height, hmax, vmax } = frame, rgb = new Uint8Array(width * height * 3);
  const sample = (p, x, y) => p.plane[Math.floor(y * p.c.v / vmax) * p.width + Math.floor(x * p.c.h / hmax)];
  const ycc = planes.length === 3 && adobeTransform !== 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 3;
    if (planes.length === 1) { rgb[o] = rgb[o + 1] = rgb[o + 2] = sample(planes[0], x, y); continue; }
    const Y = sample(planes[0], x, y), Cb = sample(planes[1], x, y) - 128, Cr = sample(planes[2], x, y) - 128;
    if (!ycc) { rgb[o] = Y; rgb[o + 1] = Cb + 128; rgb[o + 2] = Cr + 128; continue; }
    rgb[o] = clamp8(Y + 1.402 * Cr); rgb[o + 1] = clamp8(Y - 0.344136 * Cb - 0.714136 * Cr); rgb[o + 2] = clamp8(Y + 1.772 * Cb);
  }
  return { width, height, rgb };
}
const clamp8 = (value) => value < 0 ? 0 : value > 255 ? 255 : Math.round(value);

function decodeScan(bytes, start, frame, scan, restartInterval) {
  let pos = start, buffer = 0, bits = 0;
  const readBit = () => {
    if (!bits) {
      let byte = 0;
      if (pos < bytes.length) {
        byte = bytes[pos];
        if (byte === 0xFF) {
          const next = bytes[pos + 1];
          if (next === 0) pos += 2;
          else byte = 0; // marker: feed zeros, do not advance
        } else pos++;
      }
      buffer = byte; bits = 8;
    }
    bits--;
    return (buffer >> bits) & 1;
  };
  const receive = (count) => { let value = 0; for (let i = 0; i < count; i++) value = (value << 1) | readBit(); return value; };
  const extend = (value, count) => count && value < 1 << (count - 1) ? value - (1 << count) + 1 : value;
  const decode = (table) => {
    let code = readBit(), length = 1;
    while (code > table.maxcode[length]) {
      code = (code << 1) | readBit();
      if (++length > 16) throw new Error('Corrupt JPEG Huffman code');
    }
    return table.symbols[table.valptr[length] + code - table.mincode[length]];
  };
  const predictors = new Int32Array(scan.length);
  const decodeBlock = (entry, index, row, col) => {
    const c = entry.component, base = (row * c.blocksX + col) * 64;
    const t = decode(entry.dc);
    predictors[index] += t ? extend(receive(t), t) : 0;
    c.coefficients[base] = predictors[index];
    for (let k = 1; k < 64;) {
      const rs = decode(entry.ac), r = rs >> 4, s = rs & 15;
      if (!s) { if (r !== 15) break; k += 16; continue; }
      k += r;
      if (k > 63) break;
      c.coefficients[base + ZIGZAG[k]] = extend(receive(s), s);
      k++;
    }
  };
  const restart = () => {
    bits = 0;
    while (pos + 1 < bytes.length && !(bytes[pos] === 0xFF && bytes[pos + 1] >= 0xD0 && bytes[pos + 1] <= 0xD7)) {
      if (bytes[pos] === 0xFF && bytes[pos + 1] !== 0 && bytes[pos + 1] !== 0xFF) return; // a non-RST marker: stop
      pos++;
    }
    pos += 2;
    predictors.fill(0);
  };
  const single = scan.length === 1;
  const units = single ? scan[0].component.usedX * scan[0].component.usedY : frame.mcusX * frame.mcusY;
  for (let n = 0; n < units; n++) {
    if (restartInterval && n && n % restartInterval === 0) restart();
    if (single) {
      const c = scan[0].component;
      decodeBlock(scan[0], 0, Math.floor(n / c.usedX), n % c.usedX);
    } else {
      const mx = n % frame.mcusX, my = Math.floor(n / frame.mcusX);
      scan.forEach((entry, index) => {
        const c = entry.component;
        for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) decodeBlock(entry, index, my * c.v + v, mx * c.h + h);
      });
    }
  }
  // Skip to the next marker that is not stuffing or RST.
  while (pos + 1 < bytes.length && !(bytes[pos] === 0xFF && bytes[pos + 1] !== 0 && !(bytes[pos + 1] >= 0xD0 && bytes[pos + 1] <= 0xD7))) pos++;
  return pos;
}

// ---------------------------------------------------------------------------------------------------------- PLATEAU
function regionCenterDeg(region) { return [(region[0] + region[2]) / 2 / DEG, (region[1] + region[3]) / 2 / DEG]; }

function selectLeafTiles(tileset, center, half) {
  const leaves = [];
  (function visit(tile, depth, path) {
    const children = tile.children ?? [];
    if (!children.length && tile.content) leaves.push({ tile, depth, path });
    children.forEach((child, i) => visit(child, depth + 1, path + '/' + i));
  })(tileset.root, 0, 'root');
  const dLat = half / 111_320, dLon = half / (111_320 * Math.cos(center[1] * DEG));
  const selected = leaves.filter(({ tile }) => {
    if (tile.transform) throw new Error('Unexpected tile transform in PLATEAU leaf; flattening would drop it.');
    const region = tile.boundingVolume.region;
    if (!region) throw new Error('Expected region bounding volumes in the PLATEAU tileset.');
    const [lon, lat] = regionCenterDeg(region);
    return Math.abs(lon - center[0]) <= dLon && Math.abs(lat - center[1]) <= dLat;
  });
  return { leaves, selected };
}

function unionRegion(regions) {
  const out = [Infinity, Infinity, -Infinity, -Infinity, Infinity, -Infinity];
  for (const r of regions) {
    out[0] = Math.min(out[0], r[0]); out[1] = Math.min(out[1], r[1]); out[2] = Math.max(out[2], r[2]);
    out[3] = Math.max(out[3], r[3]); out[4] = Math.min(out[4], r[4]); out[5] = Math.max(out[5], r[5]);
  }
  return out;
}

const pad = (length, multiple) => (multiple - (length % multiple)) % multiple;
function paddedJson(value, startOffset, multiple) {
  const text = JSON.stringify(value);
  return Buffer.from(text + ' '.repeat(pad(startOffset + Buffer.byteLength(text), multiple)));
}

/** Move glTF CESIUM_RTC.center into the b3dm feature-table RTC_CENTER (identical semantics in CesiumJS and the 3D Tiles spec). */
function patchB3dm(bytes, keepCesiumRtc) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.toString('latin1', 0, 4) !== 'b3dm' || v.getUint32(4, true) !== 1) throw new Error('Not a b3dm v1 tile');
  const ftJson = v.getUint32(12, true), ftBin = v.getUint32(16, true), btJson = v.getUint32(20, true), btBin = v.getUint32(24, true);
  const glbStart = 28 + ftJson + ftBin + btJson + btBin;
  const glb = bytes.subarray(glbStart, v.getUint32(8, true));
  if (glb.toString('latin1', 0, 4) !== 'glTF' || glb.readUInt32LE(4) !== 2) throw new Error('b3dm does not embed a GLB v2');
  const jsonLength = glb.readUInt32LE(12);
  if (glb.readUInt32LE(16) !== 0x4E4F534A) throw new Error('GLB first chunk is not JSON');
  const gltf = JSON.parse(glb.toString('utf8', 20, 20 + jsonLength).trim());
  const rest = glb.subarray(20 + jsonLength); // BIN (+ any further chunks) unchanged
  const featureTable = JSON.parse(bytes.toString('utf8', 28, 28 + ftJson).trim() || '{}');
  const info = { batchLength: featureTable.BATCH_LENGTH ?? 0, gltfExtensionsRequired: gltf.extensionsRequired ?? [],
    images: (gltf.images ?? []).map((image) => image.mimeType ?? extname(image.uri ?? '')), draco: !!gltf.extensionsUsed?.includes('KHR_draco_mesh_compression') };
  const rtc = gltf.extensions?.CESIUM_RTC?.center;
  if (!rtc) return { bytes, rtc: featureTable.RTC_CENTER ?? null, patched: false, info };
  if (keepCesiumRtc) return { bytes, rtc: featureTable.RTC_CENTER ?? null, patched: false, info };
  if (featureTable.RTC_CENTER) throw new Error('b3dm has both RTC_CENTER and CESIUM_RTC');
  if (!Array.isArray(rtc) || rtc.length !== 3 || !rtc.every(Number.isFinite)) throw new Error('Invalid CESIUM_RTC center');
  delete gltf.extensions.CESIUM_RTC;
  if (!Object.keys(gltf.extensions).length) delete gltf.extensions;
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    if (!gltf[key]) continue;
    gltf[key] = gltf[key].filter((name) => name !== 'CESIUM_RTC');
    if (!gltf[key].length) delete gltf[key];
  }
  const newJson = paddedJson(gltf, 0, 4);
  const glbHeader = Buffer.alloc(20);
  glbHeader.write('glTF', 0, 'latin1'); glbHeader.writeUInt32LE(2, 4);
  glbHeader.writeUInt32LE(20 + newJson.length + rest.length, 8);
  glbHeader.writeUInt32LE(newJson.length, 12); glbHeader.writeUInt32LE(0x4E4F534A, 16);
  const newGlb = Buffer.concat([glbHeader, newJson, rest]);
  const newFeatureTable = paddedJson({ ...featureTable, RTC_CENTER: rtc }, 28, 8);
  const middle = bytes.subarray(28 + ftJson, glbStart); // feature-table binary + batch table, unchanged
  const header = Buffer.alloc(28);
  header.write('b3dm', 0, 'latin1'); header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + newFeatureTable.length + middle.length + newGlb.length, 8);
  header.writeUInt32LE(newFeatureTable.length, 12); header.writeUInt32LE(ftBin, 16);
  header.writeUInt32LE(btJson, 20); header.writeUInt32LE(btBin, 24);
  const out = Buffer.concat([header, newFeatureTable, middle, newGlb]);
  if ((28 + newFeatureTable.length + middle.length) % 8) throw new Error('Patched b3dm GLB is not 8-byte aligned');
  return { bytes: out, rtc, patched: true, info };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// --------------------------------------------------------------------------------------------------------- GSI grid
function decodeDemTile(bytes) {
  const { width, height, rgb } = decodePng(bytes);
  if (width !== 256 || height !== 256) throw new Error('Unexpected DEM tile size');
  const heights = new Float32Array(256 * 256);
  for (let i = 0; i < heights.length; i++) {
    const u = rgb[i * 3] * 65536 + rgb[i * 3 + 1] * 256 + rgb[i * 3 + 2];
    heights[i] = u === 0x800000 ? NaN : (u >= 0x800000 ? u - 0x1000000 : u) * 0.01;
  }
  return heights;
}

function terrainGrid(bbox, z) {
  const px0 = Math.floor(pixelX(bbox.west, z)), px1 = Math.ceil(pixelX(bbox.east, z)) - 1;
  const py0 = Math.floor(pixelY(bbox.north, z)), py1 = Math.ceil(pixelY(bbox.south, z)) - 1;
  const width = px1 - px0 + 1, height = py1 - py0 + 1, world = 256 * 2 ** z;
  if (!Number.isSafeInteger(width * height) || width <= 0 || height <= 0 || px0 < 0 || py0 < 0 || px1 >= world || py1 >= world) {
    throw new Error('Terrain bounds must be a nonempty rectangle within the GSI tile grid');
  }
  const tx0 = Math.floor(px0 / 256), tx1 = Math.floor(px1 / 256), ty0 = Math.floor(py0 / 256), ty1 = Math.floor(py1 / 256);
  const tilesX = tx1 - tx0 + 1, tilesY = ty1 - ty0 + 1;
  return { z, tx0, tx1, ty0, ty1, tilesX, tilesY, width, height, crop: { px0, px1, py0, py1 }, tileCount: tilesX * tilesY };
}

function readGsiTile(layer, z, tx, ty, extension) {
  const path = `${layer}/${z}/${tx}/${ty}.${extension}`;
  return fetchCached(`${GSI}/${path}`, join(cacheDir, 'gsi', path), { optional: true });
}

function cacheTiles(limit, load) {
  const cache = new Map();
  return (tx, ty) => {
    const key = `${tx}/${ty}`;
    const tile = cache.get(key) ?? load(tx, ty);
    cache.delete(key);
    cache.set(key, tile);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    return tile;
  };
}

function elevationReader(z, fallbackTiles) {
  const factor = 2 ** (z - 15);
  const parent = cacheTiles(16, async (tx, ty) => {
    const bytes = await readGsiTile('dem5a_png', 15, tx, ty, 'png');
    if (!bytes) return null;
    fallbackTiles?.add(`${tx}/${ty}`);
    return decodeDemTile(bytes);
  });
  return async (tx, ty) => {
    const dem = await readGsiTile('dem1a_png', z, tx, ty, 'png');
    const elevation = dem ? decodeDemTile(dem) : new Float32Array(256 * 256).fill(NaN);
    let fallback = null, filled = 0;
    if (!dem || elevation.some((h) => !Number.isFinite(h))) {
      const coarse = await parent(Math.floor(tx / factor), Math.floor(ty / factor));
      if (coarse) {
        fallback = new Uint8Array(256 * 256);
        const ox = (tx % factor) * 256 / factor, oy = (ty % factor) * 256 / factor;
        for (let y = 0; y < 256; y++) {
          const row = (oy + Math.floor(y / factor)) * 256;
          for (let x = 0; x < 256; x++) {
            const i = y * 256 + x;
            if (Number.isFinite(elevation[i])) continue;
            const h = coarse[row + ox + Math.floor(x / factor)];
            if (!Number.isFinite(h)) continue;
            elevation[i] = h;
            fallback[i] = 1;
            filled++;
          }
        }
      }
    }
    return { elevation, fallback, demAvailable: dem !== null, filled };
  };
}

async function readPhoto(z, tx, ty) {
  const bytes = await readGsiTile('seamlessphoto', z, tx, ty, 'jpg');
  if (!bytes) return null;
  const image = decodeJpeg(bytes);
  if (image.width !== 256 || image.height !== 256) throw new Error('Unexpected photo tile size');
  return image.rgb;
}

/** Bilinear orthometric height at fractional global pixel coordinates (pixel centres at +0.5). */
async function sampleTerrain(terrain, readElevation, lonDeg, latDeg) {
  const fx = pixelX(lonDeg, terrain.z) - 0.5, fy = pixelY(latDeg, terrain.z) - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
  if (x0 < terrain.tx0 * 256 || y0 < terrain.ty0 * 256 ||
      x0 + 1 >= (terrain.tx1 + 1) * 256 || y0 + 1 >= (terrain.ty1 + 1) * 256) return NaN;
  const tx = Math.floor(x0 / 256), ty = Math.floor(y0 / 256);
  const x = x0 % 256, y = y0 % 256, i = y * 256 + x;
  const { elevation: e } = await readElevation(tx, ty);
  if (x < 255 && y < 255) {
    return (e[i] * (1 - ax) + e[i + 1] * ax) * (1 - ay) +
      (e[i + 256] * (1 - ax) + e[i + 257] * ax) * ay;
  }
  const at = async (px, py) => (await readElevation(Math.floor(px / 256), Math.floor(py / 256))).elevation[(py % 256) * 256 + px % 256];
  return (e[i] * (1 - ax) + await at(x0 + 1, y0) * ax) * (1 - ay) +
    (await at(x0, y0 + 1) * (1 - ax) + await at(x0 + 1, y0 + 1) * ax) * ay;
}

// ---------------------------------------------------------------------------------------------------------- LAS 1.4
const LAS_HEADER_BYTES = 375, LAS_RECORD_BYTES = 36, LAS_SCALE = 0.001;

function lasHeader(count, { min, max }) {
  const buffer = Buffer.alloc(LAS_HEADER_BYTES);
  buffer.write('LASF', 0, 'latin1');
  buffer.writeUInt16LE(1 << 4, 6);                 // global encoding: WKT bit (required for PDRF 6-10); no CRS VLR = local ENU frame
  buffer[24] = 1; buffer[25] = 4;
  buffer.write('WebViewer tokyo-real ENU', 26, 'latin1');
  buffer.write('fetch-gsi-plateau.mjs', 58, 'latin1');
  const now = new Date(), dayOfYear = Math.floor((now - new Date(Date.UTC(now.getUTCFullYear(), 0, 1))) / 86_400_000) + 1;
  buffer.writeUInt16LE(dayOfYear, 90); buffer.writeUInt16LE(now.getUTCFullYear(), 92);
  buffer.writeUInt16LE(LAS_HEADER_BYTES, 94); buffer.writeUInt32LE(LAS_HEADER_BYTES, 96);
  buffer[104] = 7; buffer.writeUInt16LE(LAS_RECORD_BYTES, 105);
  for (let k = 0; k < 3; k++) {
    buffer.writeDoubleLE(LAS_SCALE, 131 + 8 * k);
    buffer.writeDoubleLE(max[k], 179 + 16 * k);
    buffer.writeDoubleLE(min[k], 187 + 16 * k);
  }
  buffer.writeBigUInt64LE(BigInt(count), 247);
  buffer.writeBigUInt64LE(BigInt(count), 255);     // all points are first returns
  return buffer;
}

async function writeAll(file, buffer, position = null) {
  for (let at = 0; at < buffer.length;) {
    const { bytesWritten } = await file.write(buffer, at, buffer.length - at, position === null ? null : position + at);
    if (bytesWritten === 0) throw new Error('Could not finish writing the file');
    at += bytesWritten;
  }
}

function packTerrainTile({ tx, ty, elevation, rgb }, terrain, enu, geoid, buffer, { qMin, qMax, geo }) {
  const { z, crop } = terrain;
  const px0 = Math.max(crop.px0, tx * 256), px1 = Math.min(crop.px1, tx * 256 + 255);
  const py0 = Math.max(crop.py0, ty * 256), py1 = Math.min(crop.py1, ty * 256 + 255);
  const lon = Array.from({ length: px1 - px0 + 1 }, (_, x) => lonOfPixel(px0 + x + 0.5, z));
  const cosLon = lon.map((value) => Math.cos(value * DEG)), sinLon = lon.map((value) => Math.sin(value * DEG));
  let p = 0;
  for (let py = py0; py <= py1; py++) {
    const lat = latOfPixel(py + 0.5, z);
    const s = Math.sin(lat * DEG), c = Math.cos(lat * DEG);
    const n = equatorialRadius / Math.sqrt(1 - eccentricitySquared * s * s);
    const row = (py - ty * 256) * 256 + px0 - tx * 256;
    for (let x = 0; x < lon.length; x++) {
      const i = row + x, height = elevation[i];
      if (!Number.isFinite(height)) continue;
      const h = height + geoid, nc = (n + h) * c;
      const ex = nc * cosLon[x], ey = nc * sinLon[x], ez = (n * (1 - eccentricitySquared) + h) * s;
      for (let k = 0; k < 3; k++) {
        const q = Math.round((enu[k] * ex + enu[k + 4] * ey + enu[k + 8] * ez + enu[k + 12]) / LAS_SCALE);
        if (!(q >= -0x80000000 && q <= 0x7fffffff)) {
          throw new RangeError(`ENU ${'XYZ'[k]} coordinate at tile ${z}/${tx}/${ty} quantizes to ${q}, outside the signed 32-bit LAS range (about ±2,147 km at 1 mm scale)`);
        }
        buffer.writeInt32LE(q, p + k * 4);
        qMin[k] = Math.min(qMin[k], q);
        qMax[k] = Math.max(qMax[k], q);
      }
      const r = rgb?.[i * 3] ?? 128, g = rgb?.[i * 3 + 1] ?? 128, b = rgb?.[i * 3 + 2] ?? 128;
      buffer.writeUInt16LE(Math.round((0.2126 * r + 0.7152 * g + 0.0722 * b) * 257), p + 12); // intensity = photo luminance
      buffer.writeUInt16LE(r * 257, p + 30); buffer.writeUInt16LE(g * 257, p + 32); buffer.writeUInt16LE(b * 257, p + 34);
      geo.lo[0] = Math.min(geo.lo[0], lon[x]); geo.hi[0] = Math.max(geo.hi[0], lon[x]);
      geo.lo[1] = Math.min(geo.lo[1], lat); geo.hi[1] = Math.max(geo.hi[1], lat);
      geo.lo[2] = Math.min(geo.lo[2], height); geo.hi[2] = Math.max(geo.hi[2], height);
      p += LAS_RECORD_BYTES;
    }
  }
  return buffer.subarray(0, p);
}

async function buildTerrainLas(lasPath, terrain, enu, options) {
  const { z, tx0, ty0, tilesX, tilesY, tileCount } = terrain;
  console.log(`GSI z${z}: ${tilesX}x${tilesY} = ${tileCount} tiles (dem1a_png + seamlessphoto), concurrency ${options.concurrency}`);
  const stats = { dem1aTiles: 0, dem1aMissingTiles: [], photoTiles: 0, photoMissingTiles: [], dem5aTilesFetched: 0, dem5aFilledPixels: 0 };
  const fallbackTiles = new Set(), readElevation = elevationReader(z, fallbackTiles);
  const bounds = { qMin: [Infinity, Infinity, Infinity], qMax: [-Infinity, -Infinity, -Infinity],
    geo: { lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity] } };
  const buffer = Buffer.alloc(256 * 256 * LAS_RECORD_BYTES);
  for (let p = 0; p < buffer.length; p += LAS_RECORD_BYTES) {
    buffer[p + 14] = 0x11; // return 1 of 1
    buffer[p + 16] = 2;    // ASPRS class 2 = ground
  }
  const start = performance.now(), batchSize = 16;
  let done = 0, count = 0;
  const file = await open(lasPath, 'wx');
  try {
    await writeAll(file, Buffer.alloc(LAS_HEADER_BYTES));
    for (let base = 0; base < tileCount; base += batchSize) {
      const indices = Array.from({ length: Math.min(batchSize, tileCount - base) }, (_, i) => base + i);
      const tiles = await pool(indices, options.concurrency, async (i) => {
        const tx = tx0 + i % tilesX, ty = ty0 + Math.floor(i / tilesX);
        const dem = await readElevation(tx, ty);
        const rgb = await readPhoto(z, tx, ty);
        return { tx, ty, ...dem, rgb };
      });
      for (const tile of tiles) {
        const key = `${z}/${tile.tx}/${tile.ty}`;
        if (tile.demAvailable) stats.dem1aTiles++;
        else stats.dem1aMissingTiles.push(key);
        if (tile.rgb) stats.photoTiles++;
        else stats.photoMissingTiles.push(key);
        stats.dem5aFilledPixels += tile.filled;
        const records = packTerrainTile(tile, terrain, enu, options.geoid, buffer, bounds);
        if (records.length) await writeAll(file, records);
        count += records.length / LAS_RECORD_BYTES;
        if (++done % 25 === 0 || done === tileCount) {
          console.log(`  GSI tiles ${done}/${tileCount}, ${count.toLocaleString()} valid points, ${((performance.now() - start) / 1000).toFixed(1)} s`);
        }
      }
    }
    if (!count) throw new Error('No valid terrain points in the selected bounds');
    const enuBounds = { min: bounds.qMin.map((q) => q * LAS_SCALE), max: bounds.qMax.map((q) => q * LAS_SCALE) };
    await writeAll(file, lasHeader(count, enuBounds), 0);
    stats.dem5aTilesFetched = fallbackTiles.size;
    return { count, skipped: terrain.width * terrain.height - count, enuBounds, geo: bounds.geo, scale: LAS_SCALE, offset: [0, 0, 0], stats };
  } finally {
    await file.close();
  }
}

async function* previewScanlines(terrain, readPixels) {
  const { crop, tx0, tx1 } = terrain;
  for (let py = crop.py0; py <= crop.py1; py++) {
    yield Buffer.of(0); // PNG filter type None
    const ty = Math.floor(py / 256), y = py % 256;
    for (let tx = tx0; tx <= tx1; tx++) {
      const x0 = Math.max(0, crop.px0 - tx * 256), x1 = Math.min(255, crop.px1 - tx * 256);
      yield await readPixels(tx, ty, x0, x1, y);
    }
  }
}

async function writePreviews(terrain, las, options) {
  if (!options.preview) return [];
  const { z, width, height, tx0, tx1, ty0, ty1 } = terrain;
  if (width * height > 16_000_000) {
    console.log('Skipping preview PNGs above 16 million pixels');
    return [];
  }
  const orthoPath = join(outDir, 'preview-ortho.png'), demPath = join(outDir, 'preview-dem.png');
  const photo = cacheTiles(32, (tx, ty) => readPhoto(z, tx, ty));
  await writePng(orthoPath, width, height, previewScanlines(terrain, async (tx, ty, x0, x1, y) => {
    const rgb = await photo(tx, ty);
    const start = (y * 256 + x0) * 3;
    return rgb?.subarray(start, start + (x1 - x0 + 1) * 3) ?? Buffer.alloc((x1 - x0 + 1) * 3, 128);
  }));

  const dem = cacheTiles(32, elevationReader(z));
  const lo = las.geo.lo[2], range = las.geo.hi[2] - lo || 1;
  await writePng(demPath, width, height, previewScanlines(terrain, async (tx, ty, x0, x1, y) => {
    const { elevation, fallback } = await dem(tx, ty);
    const left = x0 === 0 && tx > tx0 ? (await dem(tx - 1, ty)).elevation : null;
    const right = x1 === 255 && tx < tx1 ? (await dem(tx + 1, ty)).elevation : null;
    const above = y === 0 && ty > ty0 ? (await dem(tx, ty - 1)).elevation : null;
    const below = y === 255 && ty < ty1 ? (await dem(tx, ty + 1)).elevation : null;
    const rgb = Buffer.allocUnsafe((x1 - x0 + 1) * 3);
    for (let x = x0; x <= x1; x++) {
      const i = y * 256 + x, p = (x - x0) * 3, h = elevation[i];
      if (!Number.isFinite(h)) {
        rgb[p] = 255; rgb[p + 1] = 0; rgb[p + 2] = 255;
        continue;
      }
      const west = x > 0 ? elevation[i - 1] : left?.[i + 255];
      const east = x < 255 ? elevation[i + 1] : right?.[i - 255];
      const north = y > 0 ? elevation[i - 256] : above?.[255 * 256 + x];
      const south = y < 255 ? elevation[i + 256] : below?.[x];
      const dx = (east - west) / 2, dy = (south - north) / 2;
      const light = Number.isFinite(dx + dy) ? Math.max(0, (dx * 0.5 + dy * 0.5 + 1) / Math.sqrt(dx * dx + dy * dy + 1) / Math.sqrt(1.5)) : 0;
      const brightness = 0.35 + 0.65 * light, t = (h - lo) / range;
      rgb[p] = clamp8((fallback?.[i] ? 90 : 40 + 215 * t) * brightness);
      rgb[p + 1] = clamp8((fallback?.[i] ? 140 : 80 + 150 * t) * brightness);
      rgb[p + 2] = clamp8((fallback?.[i] ? 255 : 60 + 60 * (1 - t)) * brightness);
    }
    return rgb;
  }));
  return [orthoPath, demPath];
}

// ----------------------------------------------------------------------------------------------- core verification
async function verifyWithCore({ tilesetPath, enu, terrain, options, copcPath }) {
  const { createServer } = await import('vite');
  const server = await createServer({ root: join(repoRoot, 'packages', 'core'), configFile: false, logLevel: 'error', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const tilesetModule = await server.ssrLoadModule('/src/mesh/tilesetLoader.ts');
    const glbModule = await server.ssrLoadModule('/src/mesh/glbLoader.ts');
    const dracoModule = await server.ssrLoadModule('/src/workers/dracoDecoder.ts');
    const copcModule = await server.ssrLoadModule('/src/pointcloud/copcLoader.ts');
    const wasm = await readFile(join(repoRoot, 'packages', 'core', 'vendor', 'draco', 'draco_decoder_gltf.wasm'));
    const draco = dracoModule.createDracoDecoder(new Uint8Array(wasm));

    const tilesetUrl = new URL('file:///' + tilesetPath.split(sep).join('/')).href;
    const root = tilesetModule.parseTileset(JSON.parse(await readFile(tilesetPath, 'utf8')), tilesetUrl);
    const mine = multiply(viewerFromZUp, enu);
    const contentNodes = [];
    (function walk(node) { if (node.content) contentNodes.push(node); node.children.forEach(walk); })(root);
    const frameError = Math.max(...contentNodes.map((node) => Math.max(...node.content.transform.map((value, i) => Math.abs(value - mine[i])))));

    const enuInverse = ecefFromEnu(enu);
    const readElevation = cacheTiles(16, elevationReader(terrain.z));
    const residuals = [], perTile = [], failures = [];
    let triangles = 0, features = 0, textures = 0;
    const meshLo = [Infinity, Infinity, Infinity], meshHi = [-Infinity, -Infinity, -Infinity];
    for (const node of contentNodes) {
      const url = node.content.urls[0];
      const file = fileURLToPath(url);
      try {
        const mesh = await glbModule.decodeGlb(new Uint8Array(await readFile(file)),
          { tile: node.content, url, draco });
        textures += mesh.textureCount ?? 0;
        features += mesh.parts;
        // Per-feature footprint base: viewer -> ENU is (x, -z, y).
        const byFeature = new Map();
        for (const primitive of mesh.primitives) {
          triangles += primitive.indices.length / 3;
          const p = primitive.positions;
          for (let i = 0, n = p.length / 3; i < n; i++) {
            const e = [mesh.origin[0] + p[i * 3], -(mesh.origin[2] + p[i * 3 + 2]), mesh.origin[1] + p[i * 3 + 1]];
            for (let k = 0; k < 3; k++) { meshLo[k] = Math.min(meshLo[k], e[k]); meshHi[k] = Math.max(meshHi[k], e[k]); }
            const id = primitive.features[i];
            let list = byFeature.get(id);
            if (!list) byFeature.set(id, list = []);
            list.push(e);
          }
        }
        const tileResiduals = [];
        for (const vertices of byFeature.values()) {
          const minZ = Math.min(...vertices.map((e) => e[2]));
          const base = vertices.filter((e) => e[2] < minZ + 0.05);
          const values = [];
          for (const e of base.slice(0, 64)) {
            const g = ecefToGeodetic(transformPoint(enuInverse, e));
            const h = await sampleTerrain(terrain, readElevation, g.lon / DEG, g.lat / DEG);
            if (!Number.isFinite(h)) continue;
            const ground = transformPoint(enu, geodeticToEcef(g.lon, g.lat, h + options.geoid));
            values.push(e[2] - ground[2]);
          }
          if (values.length) tileResiduals.push(median(values));
        }
        residuals.push(...tileResiduals);
        perTile.push({ uri: relative(outDir, file).split(sep).join('/'), buildings: byFeature.size,
          medianBaseMinusTerrainM: round(median(tileResiduals), 3), textures: mesh.textureCount ?? 0, compression: mesh.compression ?? [] });
      } catch (error) {
        failures.push({ uri: url, error: error.message });
      }
    }
    // COPC header through the core parser.
    const copcBytes = Buffer.alloc(589);
    const file = await open(copcPath, 'r');
    try {
      for (let at = 0; at < copcBytes.length;) {
        const { bytesRead } = await file.read(copcBytes, at, copcBytes.length - at, at);
        if (bytesRead === 0) throw new Error('COPC header is truncated');
        at += bytesRead;
      }
    } finally {
      await file.close();
    }
    const header = copcModule.parseCopcHeader(copcBytes);
    const copcBox = { min: header.center.map((c) => c - header.halfSize), max: header.center.map((c) => c + header.halfSize) };
    const abs = residuals.map(Math.abs);
    return {
      method: 'packages/core parseTileset() + decodeGlb() (Draco via core vendor wasm) + parseCopcHeader(), loaded through vite SSR',
      tilesetFrameMaxAbsDifference: frameError,
      contentTiles: contentNodes.length, decodedTiles: contentNodes.length - failures.length, failures,
      buildings: features, triangles, textures,
      buildingsEnuBounds: { min: meshLo.map((v) => round(v, 3)), max: meshHi.map((v) => round(v, 3)) },
      copcHeader: { pointCount: header.count, pointFormat: header.pointFormat, cubeCenter: header.center.map((v) => round(v, 3)),
        halfSize: round(header.halfSize, 3), spacing: header.spacing, cube: { min: copcBox.min.map((v) => round(v, 3)), max: copcBox.max.map((v) => round(v, 3)) } },
      buildingBaseVsTerrain: {
        description: 'Per building: median of (lowest footprint vertex ENU z - bilinear DEM1A ENU z at the same lat/lon), in metres.',
        buildingsSampled: residuals.length,
        median: round(median(residuals), 3), mean: round(residuals.reduce((a, b) => a + b, 0) / residuals.length, 3),
        p10: round(quantile(residuals, 0.1), 3), p90: round(quantile(residuals, 0.9), 3),
        within1m: round(abs.filter((v) => v <= 1).length / abs.length, 4), within2m: round(abs.filter((v) => v <= 2).length / abs.length, 4),
      },
      perTile,
    };
  } finally {
    await server.close();
  }
}

const round = (value, digits) => Number.isFinite(value) ? +value.toFixed(digits) : null;
function quantile(values, q) { if (!values.length) return NaN; const s = [...values].sort((a, b) => a - b); const i = (s.length - 1) * q, lo = Math.floor(i); return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo); }
const median = (values) => quantile(values, 0.5);

// -------------------------------------------------------------------------------------------------------------- serve
async function serve(port) {
  const files = await readdir(outDir, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const copcNames = files.filter((file) => file.isFile() && /\.copc\.laz$/i.test(file.name)).map((file) => file.name).sort();
  const types = { '.json': 'application/json', '.b3dm': 'application/octet-stream', '.laz': 'application/octet-stream', '.png': 'image/png' };
  createHttpServer(async (request, response) => {
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cross-Origin-Resource-Policy': 'cross-origin', 'Accept-Ranges': 'bytes' };
    if (request.method === 'OPTIONS') { response.writeHead(204, headers).end(); return; }
    let path;
    try {
      path = resolve(outDir, '.' + decodeURIComponent(new URL(request.url, 'http://x').pathname));
    } catch {
      response.writeHead(400, headers).end();
      return;
    }
    if (!path.startsWith(outDir + sep) || path.includes(sep + '.cache')) { response.writeHead(403, headers).end(); return; }
    let info;
    try { info = await stat(path); } catch { response.writeHead(404, headers).end(); return; }
    if (!info.isFile()) { response.writeHead(404, headers).end(); return; }
    headers['Content-Type'] = types[extname(path)] ?? 'application/octet-stream';
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
    if (range) {
      const start = range[1] ? +range[1] : Math.max(0, info.size - +range[2]);
      const end = range[1] && range[2] ? Math.min(+range[2], info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) { response.writeHead(416, { ...headers, 'Content-Range': `bytes */${info.size}` }).end(); return; }
      response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${info.size}`, 'Content-Length': end - start + 1 });
      createReadStream(path, { start, end }).pipe(response);
    } else {
      response.writeHead(200, { ...headers, 'Content-Length': info.size });
      createReadStream(path).pipe(response);
    }
  }).listen(port, '127.0.0.1', () => {
    console.log(`Serving ${outDir} on http://127.0.0.1:${port}/`);
    console.log(`  3D Tiles: http://127.0.0.1:${port}/plateau/tileset.json`);
    for (const name of copcNames) console.log(`  COPC:     http://127.0.0.1:${port}/${encodeURIComponent(name)}`);
  });
}

// --------------------------------------------------------------------------------------------------------------- main
async function preparePlateau(options) {
  const tilesetPath = join(outDir, 'plateau', 'tileset.json');
  if (options.skipPlateau) {
    const local = JSON.parse(await readFile(tilesetPath, 'utf8'));
    const union = local.root?.boundingVolume?.region;
    if (union?.length !== 6 || !union.every(Number.isFinite)) {
      throw new Error('--skip-plateau requires a local tileset with a root boundingVolume.region');
    }
    const tiles = [local.root], tileRecords = [];
    while (tiles.length) {
      const tile = tiles.pop();
      const uri = tile.content?.uri ?? tile.content?.url;
      if (uri) tileRecords.push({ uri, region: tile.boundingVolume?.region });
      tiles.push(...(tile.children ?? []).toReversed());
    }
    console.log(`Reusing PLATEAU tileset ${tilesetPath}`);
    return { tilesetPath, union, tileRecords };
  }
  await mkdir(join(outDir, 'plateau', 'data'), { recursive: true });

  // 1. PLATEAU tileset + subset.
  console.log('PLATEAU: ' + PLATEAU.tilesetUrl);
  const tilesetBytes = await fetchCached(PLATEAU.tilesetUrl, join(cacheDir, 'plateau', 'tileset.json'));
  const source = JSON.parse(tilesetBytes.toString('utf8'));
  const { leaves, selected } = selectLeafTiles(source, options.center, options.half);
  if (!selected.length) throw new Error('No PLATEAU leaf tiles inside the AOI');
  console.log(`  ${leaves.length} leaf tiles in the ward, ${selected.length} selected around ${options.center.join(',')} (±${options.half} m)`);
  const cors = { tileset: await corsProbe(PLATEAU.tilesetUrl) };
  const baseUrl = new URL('.', PLATEAU.tilesetUrl).href;
  cors.b3dm = await corsProbe(new URL(selected[0].tile.content.uri, baseUrl).href);

  const tileRecords = await pool(selected, options.concurrency, async ({ tile, depth, path }) => {
    const uri = tile.content.uri;
    const original = await fetchCached(new URL(uri, baseUrl).href, join(cacheDir, 'plateau', uri));
    const result = patchB3dm(original, options.keepCesiumRtc);
    const target = join(outDir, 'plateau', uri);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, result.bytes);
    return { uri, sourcePath: path, depth, region: tile.boundingVolume.region, bytes: result.bytes.length, originalBytes: original.length,
      sha256: sha256(result.bytes), originalSha256: sha256(original), cesiumRtcMovedToRtcCenter: result.patched, rtcCenter: result.rtc,
      buildings: result.info.batchLength, gltfExtensionsRequired: result.info.gltfExtensionsRequired, images: result.info.images };
  });
  const union = unionRegion(selected.map(({ tile }) => tile.boundingVolume.region));
  const local = {
    asset: { ...source.asset, tilesetVersion: 'tokyo-real subset of ' + PLATEAU.id },
    properties: source.properties,
    geometricError: source.geometricError ?? source.root.geometricError,
    root: {
      boundingVolume: { region: union },
      geometricError: source.root.geometricError,
      refine: 'ADD',
      children: selected.map(({ tile }) => ({ boundingVolume: tile.boundingVolume, geometricError: tile.geometricError,
        ...(tile.refine ? { refine: tile.refine } : {}), content: tile.content })),
    },
  };
  await writeFile(tilesetPath, JSON.stringify(local, null, 1));
  return { tilesetPath, union, source, leaves, cors, tileRecords };
}

function terrainBbox(union, options) {
  const [lon, lat] = options.terrainCenter ?? options.center;
  const metresPerDegreeLon = 111_320 * Math.cos(lat * DEG);
  if (options.terrainHalf !== null) {
    const dx = options.terrainHalf / metresPerDegreeLon, dy = options.terrainHalf / 111_320;
    return { west: lon - dx, south: lat - dy, east: lon + dx, north: lat + dy };
  }
  const dx = options.margin / metresPerDegreeLon, dy = options.margin / 111_320;
  const west = union[0] / DEG - dx, south = union[1] / DEG - dy, east = union[2] / DEG + dx, north = union[3] / DEG + dy;
  if (!options.terrainCenter) return { west, south, east, north };
  return { west: lon - (east - west) / 2, south: lat - (north - south) / 2,
    east: lon + (east - west) / 2, north: lat + (north - south) / 2 };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.serve) return serve(options.port);
  if (!existsSync(optimizerExe)) throw new Error(`Missing ${optimizerExe}. Build the optimizer release binary first.`);
  const copcPath = join(outDir, options.copcName);
  if (existsSync(copcPath) && !(await stat(copcPath)).isFile()) throw new Error(`COPC output must be a file: ${copcPath}`);
  const { tilesetPath, union, source, leaves, cors, tileRecords } = await preparePlateau(options);

  // 2. Shared ENU frame (identical to tilesetLoader.ts for this local tileset).
  const sphere = regionSphereCenter(union);
  const enu = enuFromEcef(sphere.center);
  const originGeo = ecefToGeodetic(sphere.center);
  const liveOffsetEnu = source ? transformPoint(enu, regionSphereCenter(source.root.boundingVolume.region).center) : null;
  console.log(`  ENU origin (ECEF) ${sphere.center.map((v) => v.toFixed(3)).join(', ')} = lon ${(originGeo.lon / DEG).toFixed(6)} lat ${(originGeo.lat / DEG).toFixed(6)} h ${originGeo.height.toFixed(2)}`);

  // 3. Stream GSI terrain to LAS, then convert it to COPC.
  const bbox = terrainBbox(union, options);
  const terrain = terrainGrid(bbox, options.zoom);
  await mkdir(cacheDir, { recursive: true });
  const tempDir = await mkdtemp(join(cacheDir, 'terrain-las-'));
  const tempLas = join(tempDir, 'terrain.las');
  let las, optimizerReport;
  try {
    las = await buildTerrainLas(tempLas, terrain, enu, options);
    console.log(`LAS 1.4 PDRF 7: ${las.count.toLocaleString()} points (${las.skipped} nodata pixels skipped)`);
    let lasPath = tempLas;
    if (options.keepLas) {
      lasPath = join(cacheDir, options.copcName.replace(/(?:\.copc)?\.laz$/i, '') + '.las');
      await rename(tempLas, lasPath);
    }
    console.log('webviewer-opt copc ...');
    const args = ['copc', lasPath, '-o', copcPath, '--force', '--json'];
    if (options.memoryBudgetMb !== null) args.push('--memory-budget-mb', String(options.memoryBudgetMb));
    if (options.hierarchyPageLimit !== null) args.push('--hierarchy-page-limit', String(options.hierarchyPageLimit));
    const report = execFileSync(optimizerExe, args, { encoding: 'utf8' });
    console.log(report.trim());
    optimizerReport = JSON.parse(report);
  } finally {
    await rm(tempLas, { force: true });
    await rmdir(tempDir);
  }
  const inspect = execFileSync(optimizerExe, ['inspect', '--header-only', copcPath], { encoding: 'utf8' });
  console.log(inspect.trim());
  const previews = await writePreviews(terrain, las, options);

  // 5. Verification through packages/core.
  let verification = null;
  if (options.verify) {
    console.log('Verifying with packages/core (vite SSR) ...');
    verification = await verifyWithCore({ tilesetPath, enu, terrain, options, copcPath });
    console.log(`  frame max |Δ| ${verification.tilesetFrameMaxAbsDifference.toExponential(2)}; decoded ${verification.decodedTiles}/${verification.contentTiles} tiles; ` +
      `${verification.buildings} buildings; base-terrain median ${verification.buildingBaseVsTerrain.median} m (p10 ${verification.buildingBaseVsTerrain.p10}, p90 ${verification.buildingBaseVsTerrain.p90})`);
  }

  // 6. Manifest.
  const fileEntry = async (path) => ({ path: relative(repoRoot, path).split(sep).join('/'), bytes: (await stat(path)).size });
  const fileNames = [tilesetPath, copcPath, ...previews];
  for (const { uri } of tileRecords) {
    const path = resolve(outDir, 'plateau', uri);
    if (path.startsWith(join(outDir, 'plateau') + sep) && existsSync(path)) fileNames.push(path);
  }
  const deg = (r) => ({ west: r[0] / DEG, south: r[1] / DEG, east: r[2] / DEG, north: r[3] / DEG, minHeight: r[4], maxHeight: r[5] });
  const manifest = {
    name: 'tokyo-real',
    title: 'Real Tokyo digital twin: PLATEAU LOD2 textured buildings + GSI DEM1A 1 m orthophoto-coloured terrain',
    area: { name: '東京都千代田区 丸の内・大手町・有楽町（東京駅西側）', nameEn: 'Marunouchi / Otemachi / Yurakucho (west of Tokyo Station), Chiyoda-ku, Tokyo',
      aoiCenterLonLat: options.center, aoiHalfSizeMeters: options.half,
      note: options.skipPlateau ? 'PLATEAU tiles were reused from the existing local tileset.' :
        'Tiles were picked by leaf-tile centre inside the AOI; the east edge is the Chiyoda/Chuo ward boundary (Tokyo Station east side is Chuo-ku and not in this dataset).',
      buildingsRegionDeg: deg(union), terrainBboxDeg: bbox },
    frame: {
      kind: 'ENU, Z-up, metres (X east, Y north, Z up)',
      derivedFrom: 'plateau/tileset.json root.boundingVolume.region -> tilesetLoader.ts toSphere() centre (AABB centre of the ECEF region corners) -> enuFromEcef()',
      originEcef: sphere.center, originGeodetic: { lonDeg: originGeo.lon / DEG, latDeg: originGeo.lat / DEG, ellipsoidHeightM: originGeo.height },
      enuFromEcefColumnMajor: [...enu],
      pointCloudPlacement: `${options.copcName} stores ENU metres in this frame (no CRS VLR); load both layers with identity layer transforms.`,
      liveTilesetNote: liveOffsetEnu ?
        `The live PLATEAU tileset has a larger root region (whole ward), so tilesetLoader.ts would derive a different ENU origin from it: its origin lies at ENU ${liveOffsetEnu.map((v) => v.toFixed(2)).join(', ')} m of this frame. The point cloud aligns with the local plateau/tileset.json only.` : null,
    },
    plateau: {
      provider: '国土交通省 Project PLATEAU', dataset: PLATEAU, catalogLicenseNote: 'PLATEAU open data, see https://www.mlit.go.jp/plateau/site-policy/ (CC BY 4.0 compatible terms).',
      liveTilesetUrl: PLATEAU.tilesetUrl, cors: cors ?? null,
      sourceTileset: source ? { leafTiles: leaves.length, rootRegionDeg: deg(source.root.boundingVolume.region), rootGeometricError: source.root.geometricError } : null,
      local: options.skipPlateau ? {
        tileset: 'samples/tokyo-real/plateau/tileset.json', reused: true, tileCount: tileRecords.length, tiles: tileRecords,
      } : {
        tileset: 'samples/tokyo-real/plateau/tileset.json',
        structure: 'Flat subset: root (union region of the selected leaves, no content, refine ADD) with the original leaf tiles as children; ' +
          'each child keeps its exact original boundingVolume region, content.boundingVolume, geometricError and content URI. The source has no tile transforms.',
        tileCount: tileRecords.length, buildingCount: tileRecords.reduce((sum, t) => sum + t.buildings, 0),
        totalBytes: tileRecords.reduce((sum, t) => sum + t.bytes, 0),
        b3dmPatch: options.keepCesiumRtc ? 'Original CDN bytes, including CESIUM_RTC, which the viewer reads natively.' :
          'Each glTF extensions.CESIUM_RTC.center was moved verbatim into the b3dm feature table RTC_CENTER and CESIUM_RTC was removed from extensionsUsed/extensionsRequired. ' +
          'Geometry, batch table, Draco buffers and WebP textures are byte-identical.',
        tiles: tileRecords,
      },
    },
    gsi: {
      provider: '国土地理院 (GSI Japan) 地理院タイル',
      elevation: { layer: 'dem1a_png (基盤地図情報数値標高モデル DEM1A, 1 m mesh)', url: GSI + '/dem1a_png/{z}/{x}/{y}.png', zoom: options.zoom,
        groundPixelMeters: round(40_075_016.686 / 2 ** options.zoom / 256 * Math.cos((options.terrainCenter ?? options.center)[1] * DEG), 3),
        decoding: 'u = R*65536 + G*256 + B; 0x800000 = nodata; u >= 0x800000 -> u - 0x1000000; h_ortho = u * 0.01 m',
        fallback: 'dem5a_png z15 (5 m) nearest sample for missing dem1a tiles or nodata pixels' },
      photo: { layer: 'seamlessphoto (全国最新写真（シームレス）)', url: GSI + '/seamlessphoto/{z}/{x}/{y}.jpg', zoom: options.zoom, decoder: 'built-in baseline JPEG decoder (no dependencies)' },
      tileCount: terrain.tileCount, ...las.stats,
      geoid: { model: 'GSIGEO2011 (constant approximation for central Tokyo)', offsetMeters: options.geoid, formula: 'h_ellipsoid = h_ortho + geoid' },
      orthometricHeightRangeM: [round(las.geo.lo[2], 2), round(las.geo.hi[2], 2)],
    },
    pointCloud: {
      file: relative(repoRoot, copcPath).split(sep).join('/'), bytes: (await stat(copcPath)).size, pointCount: las.count, nodataPixelsSkipped: las.skipped,
      format: 'COPC 1.0, LAS 1.4 PDRF 7 (16-bit RGB = 8-bit orthophoto * 257, intensity = luminance, class 2 ground)',
      scale: las.scale, offset: las.offset, enuBounds: las.enuBounds, geographicBoundsDeg: { west: las.geo.lo[0], south: las.geo.lo[1], east: las.geo.hi[0], north: las.geo.hi[1] },
      optimizerInspect: inspect.trim(),
      optimizerReport,
    },
    alignment: verification,
    attribution: [
      '出典：国土交通省 Project PLATEAU（3D都市モデル 千代田区 建築物モデル LOD2）',
      '出典：国土地理院 地理院タイル（基盤地図情報数値標高モデル DEM1A / DEM5A、全国最新写真（シームレス））',
      'Source: MLIT Project PLATEAU; Geospatial Information Authority of Japan (GSI) tiles.',
    ],
    usage: [
      'Build: node scripts/fetch-gsi-plateau.mjs (re-runs reuse samples/tokyo-real/.cache/).',
      'Serve: node scripts/fetch-gsi-plateau.mjs --serve  (http://127.0.0.1:8787 with CORS, CORP cross-origin and HTTP Range).',
      `Viewer: Load tileset http://127.0.0.1:8787/plateau/tileset.json and COPC http://127.0.0.1:8787/${encodeURIComponent(options.copcName)}; both share the ENU frame above.`,
    ],
    files: await Promise.all(fileNames.map(fileEntry)),
    generatedAt: new Date().toISOString(),
    generator: 'scripts/fetch-gsi-plateau.mjs ' + process.argv.slice(2).join(' '),
  };
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Wrote ' + join(outDir, 'manifest.json'));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
