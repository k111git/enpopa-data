// Prepares the wind for the enpopa app: for each model, finds the newest complete run on
// Open-Meteo's open-data bucket, cuts the app's area out of every forecast hour, and writes
// one small file per hour plus a land mask and a manifest (latest.json) to site/, which the
// workflow publishes on GitHub Pages. Besides the wind models it does DWD's EWAM wave model
// (wave, swell and wind-wave height, period and direction); the app reads the first three, the
// total sea, and checks their names and scales in the manifest (its web/engine/waves.js). And it
// does the surface currents of Copernicus Marine's global SMOC (Mercator Ocean, 1/12°, with tides and
// wave drift), which Open-Meteo mirrors as meteofrance_currents (the app's web/engine/currents.js).
// ECMWF's IFS (9 km) is on a reduced Gaussian grid on Open-Meteo, not a regular one; it is interpolated
// onto a regular 0.1° grid here (gaussian.mjs), and the app only reads it from these files.
//
// File format (version 1), for each hour <model>/<run>/<valid>.bin:
//   raw deflate of, for each variable in turn, the int16 grid (ny rows south to north, nx
//   columns west to east, value = round(x * scale) with the variable's scale from the
//   manifest, nodata = -32768, e.g. land in the wave model) coded as
//   d = v - (left + below - below-left)  (the left or below neighbour alone on the first
//   column/row, 0 at the corner), zigzag-mapped to uint16, low bytes of all cells then high bytes.
// mask.bin: raw deflate of ny * nx bytes, 1 = water.
//
// Usage: node build.mjs [site dir]   (default: site). Prints changed=true|false for the workflow.
// MODELS=smoc,ewam node build.mjs site builds only those models (the others stay as they are).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { BlockCacheBackend, LruBlockCache, OmDataType, OmFileReader, OmHttpBackend } from '@openmeteo/file-reader';
import { octahedral, regrid, regridPlan } from './gaussian.mjs';
import { iconPlan } from './icon.mjs';

const SITE = path.resolve(process.argv[2] || 'site');
const S3_ROOT = 'https://openmeteo.s3.amazonaws.com';
const FORMAT = 1;
const NODATA = -32768;
// wind in 0.1 m/s, as Open-Meteo stores it
const WIND = ['wind_u_component_10m', 'wind_v_component_10m', 'wind_gusts_10m'].map((name) => ({ name, scale: 10 }));
// EWAM's own steps: height 0.02 m, period 0.05 s, direction 1° (where the waves come from)
const WAVES = ['wave', 'swell_wave', 'wind_wave'].flatMap((w) => [
  { name: `${w}_height`, scale: 50 }, { name: `${w}_period`, scale: 20 }, { name: `${w}_direction`, scale: 1 },
]);
// surface current u (east) and v (north) in m/s, in Open-Meteo's steps of 0.05 m/s
const CURRENTS = ['ocean_u_current', 'ocean_v_current'].map((name) => ({ name, scale: 20 }));
// Must match WINDOW in the app's web/engine/models.js; the app checks rows and cols in the
// manifest and reads Open-Meteo directly when they differ.
const WINDOW = [38.4, 44.0, 0.0, 10.0];  // south, north, west, east
const KEEP_RUNS = 2;       // per model: the newest and the one before, for downloads in progress
const PARALLEL = 6;        // hours read at once

const round6 = (x) => Math.round(x * 1e6) / 1e6;
// dlat/dlon: grid spacing (the same unless the grid isn't square, like EWAM's).
// gaussian: N of the octahedral reduced Gaussian grid the source is on (ECMWF's O1280); the regular
// grid given (srcLat0 ... srcNx) is then the one it is interpolated onto, global so rows and cols work
// as for the others.
// native: the source is on DWD's native ICON grid (icon.mjs); the regular grid given is then the one it
// is interpolated onto, the one Open-Meteo had it on before.
function model(def) {
  const { srcLat0, srcLon0, dlat, dlon = dlat, srcNy, srcNx } = def;
  const [s, n, w, e] = WINDOW;
  const rows = [Math.max(0, Math.round((s - srcLat0) / dlat)), Math.min(srcNy, Math.round((n - srcLat0) / dlat) + 1)];
  const cols = [Math.max(0, Math.round((w - srcLon0) / dlon)), Math.min(srcNx, Math.round((e - srcLon0) / dlon) + 1)];
  const m = {
    mask: true, ...def, dlon, rows, cols, ny: rows[1] - rows[0], nx: cols[1] - cols[0],
    lat0: round6(srcLat0 + rows[0] * dlat), lon0: round6(srcLon0 + cols[0] * dlon),
  };
  if (m.gaussian) m.plan = regridPlan(octahedral(m.gaussian), m);
  return m;
}

const MODELS = [
  model({ key: 'arome-hd', source: 'meteofrance_arome_france_hd', variables: WIND, srcLat0: 37.5, srcLon0: -12.0, dlat: 0.01, srcNy: 1791, srcNx: 2801 }),
  // ICON-EU on its native grid (~6.5 km triangles) since 30 November 2026, interpolated onto the regular
  // 0.0625° grid Open-Meteo had it on until then (dwd_icon_eu, no longer updated), so the files stay the same
  model({ key: 'icon-eu', source: 'dwd_icon_eu_native', variables: WIND, srcLat0: 29.5, srcLon0: -23.5, dlat: 0.0625, srcNy: 657, srcNx: 1377,
    runHours: [0, 6, 12, 18], native: true }),
  // runs at 00 and 12 UTC to +78 h; no land mask, land is nodata
  model({ key: 'ewam', source: 'dwd_ewam', variables: WAVES, srcLat0: 30.0, srcLon0: -10.5, dlat: 0.05, dlon: 0.1, srcNy: 721, srcNx: 526, mask: false }),
  // Copernicus SMOC currents: one run a day (00 UTC, out around 12 UTC), 24 h of analysis before it
  // and 240 h of forecast; no land mask, land is nodata. Row 0 is at 80° S and column 0 at 180° W, as
  // in Copernicus' files (Open-Meteo's metadata puts the cells half a step further north-east).
  model({ key: 'smoc', source: 'meteofrance_currents', variables: CURRENTS, srcLat0: -80, srcLon0: -180, dlat: 1 / 12, srcNy: 2041, srcNx: 4320, mask: false }),
  // ECMWF IFS HRES, 9 km on its O1280 grid, interpolated to 0.1°. 00 and 12 UTC reach +360 h (hourly
  // to +90 h, then 3- and 6-hourly), 06 and 18 UTC only +144 h. Only the long runs are prepared, cut at
  // +240 h, the first 10 days the app shows (KOL-113).
  model({ key: 'ecmwf-ifs', source: 'ecmwf_ifs', variables: WIND, srcLat0: -90, srcLon0: -180, dlat: 0.1, srcNy: 1801, srcNx: 3600, gaussian: 1280,
    runHours: [0, 12], maxLead: 240 }),
];

const pad = (n) => String(n).padStart(2, '0');
// 2026-11-20T06:00Z -> 20261120T0600Z, as the app builds file names too
export const stamp = (t) => {
  const d = new Date(t * 1000);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z`;
};
const parseTime = (s) => Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`) / 1000;
const runUrl = (m, run) => {
  const d = new Date(run * 1000);
  return `${S3_ROOT}/data_spatial/${m.source}/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/`
    + `${pad(d.getUTCDate())}/${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z`;
};
const omUrl = (m, run, valid) => {
  const d = new Date(valid * 1000);
  return `${runUrl(m, run)}/${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    + `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}.om`;
};

async function retry(fn, tries = 4) {
  for (let k = 0; ; k++) {
    try { return await fn(); } catch (e) {
      if (k + 1 >= tries) throw e;
      await new Promise((r) => setTimeout(r, 2000 * 3 ** k));
    }
  }
}

async function getJson(url, missingOk = false) {
  return retry(async () => {
    const r = await fetch(url, { cache: 'no-cache' });
    if (missingOk && (r.status === 403 || r.status === 404)) return null;
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.json();
  });
}

const usable = (m, meta) => meta?.completed && m.variables.every((v) => meta.variables?.includes(v.name))
  && (!m.runHours || m.runHours.includes(new Date(parseTime(meta.reference_time) * 1000).getUTCHours()));

// newest complete run at one of the model's run hours (the same choice the app makes), its hours cut
// at maxLead hours after the run
async function findRun(m) {
  let meta = await getJson(`${S3_ROOT}/data_spatial/${m.source}/latest.json`);
  let ref = parseTime(meta.reference_time);
  for (let back = 0; !usable(m, meta); back++) {
    if (back > 24) throw new Error(`no complete ${m.key} run found`);
    ref -= 3600;
    const hourOk = !m.runHours || m.runHours.includes(new Date(ref * 1000).getUTCHours());
    meta = hourOk ? await getJson(`${runUrl(m, ref)}/meta.json`, true) : null;
  }
  const run = parseTime(meta.reference_time);
  const times = meta.valid_times.map(parseTime).filter((t) => !m.maxLead || t <= run + m.maxLead * 3600);
  return { run, times, published: meta.last_modified_time };
}

// ---------------------------------------------------------------- reading .om files

const blocks = new LruBlockCache(128 << 10, 512);

async function withReader(url, fn) {
  const http = new OmHttpBackend({ url, eTagValidation: false });
  const backend = BlockCacheBackend.withStringKeys(http, blocks, url);
  http.fileSize = await backend.count();
  const reader = await OmFileReader.create(backend);
  try { return await fn(reader); } finally { reader.dispose(); }
}

let reading = 0;
const waiting = [];
async function slot(fn) {
  if (reading >= 3) await new Promise((r) => waiting.push(r));
  reading++;
  try { return await fn(); } finally { reading--; waiting.shift()?.(); }
}

async function readRange(v, rows, cols) {
  const ranges = [{ start: rows[0], end: rows[1] }, { start: cols[0], end: cols[1] }];
  await v.readPrefetch({ ranges });
  return slot(() => v.read({ type: OmDataType.FloatArray, ranges, prefetch: false }));
}

// float grids of the named variables (null: the file's root variable); a missing one is NaN
function readFields(url, names, rows, cols) {
  const size = (rows[1] - rows[0]) * (cols[1] - cols[0]);
  return retry(() => withReader(url, async (root) => {
    if (!names) return [await readRange(root, rows, cols)];
    return Promise.all(names.map(async (name) => {
      const v = await root.getChildByName(name);
      if (!v) return new Float32Array(size).fill(NaN);  // e.g. gusts at +0 h
      try { return await readRange(v, rows, cols); } finally { v.dispose(); }
    }));
  }));
}

// The same for a model on a Gaussian or native ICON grid: each variable's points along the plan's ranges
// (the root variable's if names is null), interpolated onto the model's regular grid
function readPlan(url, names, plan) {
  const readAll = async (v) => {
    const ranges = plan.ranges.map((q) => [{ start: 0, end: 1 }, q]);
    await Promise.all(ranges.map((r) => v.readPrefetch({ ranges: r })));
    const out = new Float32Array(plan.size);
    let at = 0;
    for (const r of ranges) {
      const a = await slot(() => v.read({ type: OmDataType.FloatArray, ranges: r, prefetch: false }));
      out.set(a, at);
      at += a.length;
    }
    return out;
  };
  return retry(() => withReader(url, async (root) => {
    if (!names) return [await readAll(root)];
    return Promise.all(names.map(async (name) => {
      const v = await root.getChildByName(name);
      if (!v) return new Float32Array(plan.cells).fill(NaN);
      try { return regrid(plan, await readAll(v)); } finally { v.dispose(); }
    }));
  }));
}

const read = (m, url, names) => (m.plan ? readPlan(url, names, m.plan) : readFields(url, names, m.rows, m.cols));

// ---------------------------------------------------------------- encoding

export function encode(fields, ny, nx, scales) {
  const n = ny * nx, out = new Uint8Array(fields.length * 2 * n);
  fields.forEach((f, p) => {
    const q = new Int16Array(n), scale = scales[p];
    for (let k = 0; k < n; k++) {
      const v = f[k];
      q[k] = v === v ? Math.max(-32767, Math.min(32767, Math.round(v * scale))) : NODATA;
    }
    const base = p * 2 * n;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const k = y * nx + x;
        const pred = x && y ? q[k - 1] + q[k - nx] - q[k - nx - 1] : x ? q[k - 1] : y ? q[k - nx] : 0;
        const d = (q[k] - pred) << 16 >> 16;           // wraps to int16, as the decoder does
        const z = ((d << 1) ^ (d >> 15)) & 0xffff;     // zigzag
        out[base + k] = z & 255;
        out[base + n + k] = z >> 8;
      }
    }
  });
  return zlib.deflateRawSync(out, { level: 9 });
}

// ---------------------------------------------------------------- site

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const writeAtomic = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, data);
  fs.renameSync(`${file}.tmp`, file);
};

async function buildModel(m, manifest) {
  const dir = path.join(SITE, m.key);
  let changed = false;
  if (m.native && !m.plan) m.plan = await iconPlan(`${S3_ROOT}/data/${m.source}/static/coordinates.om`, m);

  const maskFile = path.join(dir, 'mask.bin');
  if (m.mask && !fs.existsSync(maskFile)) {
    const url = `${S3_ROOT}/data/${m.source}/static/HSURF.om`;
    let water;
    if (m.plan) {
      // water where the interpolation draws at least half from water points
      const [height] = await readPlan(url, null, m.plan);
      water = Uint8Array.from(regrid(m.plan, height.map((h) => (h === -999 ? 1 : 0))), (f) => (f >= 0.5 ? 1 : 0));
    } else {
      const [height] = await read(m, url, null);
      water = new Uint8Array(height.length);
      for (let k = 0; k < height.length; k++) water[k] = height[k] === -999 ? 1 : 0;  // Open-Meteo marks water as -999
    }
    writeAtomic(maskFile, zlib.deflateRawSync(water, { level: 9 }));
    changed = true;
  }

  const { run, times, published } = await findRun(m);
  const runDir = path.join(dir, stamp(run));
  const entry = (manifest.models[m.key] ??= { runs: [] });
  if (!entry.runs.some((r) => r.run === run)) {
    const started = Date.now();
    let next = 0, bytes = 0;
    const work = async () => {
      while (next < times.length) {
        const t = times[next++], file = path.join(runDir, `${stamp(t)}.bin`);
        if (fs.existsSync(file)) { bytes += fs.statSync(file).size; continue; }  // left by a cut-short build
        const fields = await read(m, omUrl(m, run, t), m.variables.map((v) => v.name));
        const buf = encode(fields, m.ny, m.nx, m.variables.map((v) => v.scale));
        writeAtomic(file, buf);
        bytes += buf.length;
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    console.error(`${m.key} ${stamp(run)}: ${times.length} hours, ${(bytes / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1e3).toFixed(0)} s`);
    entry.runs.unshift({ run, times, published, bytes });
    changed = true;
  } else {
    console.error(`${m.key} ${stamp(run)}: up to date`);
  }

  // runs built before the model got its run hours (ECMWF's 06/18 UTC ones) are dropped
  const atRunHour = (r) => !m.runHours || m.runHours.includes(new Date(r.run * 1000).getUTCHours());
  entry.runs = entry.runs.filter(atRunHour).sort((a, b) => b.run - a.run).slice(0, KEEP_RUNS);
  const keep = new Set(entry.runs.map((r) => stamp(r.run)));
  for (const name of fs.readdirSync(dir)) {
    if (/^\d{8}T\d{4}Z$/.test(name) && !keep.has(name)) {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      changed = true;
    }
  }
  const scales = m.variables.map((v) => v.scale);
  Object.assign(entry, {
    rows: m.rows, cols: m.cols, ny: m.ny, nx: m.nx, lat0: m.lat0, lon0: m.lon0, dlat: m.dlat, dlon: m.dlon,
    variables: m.variables.map((v) => v.name), scales, nodata: NODATA,
    // one scale for all variables (the wind models), as the app checks it
    ...(scales.every((x) => x === scales[0]) ? { scale: scales[0] } : {}),
    ...(m.mask ? { mask: 'mask.bin' } : {}),
  });
  return changed;
}

async function main() {
  fs.mkdirSync(SITE, { recursive: true });
  const file = path.join(SITE, 'latest.json');
  const old = readJson(file);
  const manifest = old?.format === FORMAT ? old : { models: {} };
  let changed = !old || old.format !== FORMAT;
  const errors = [];
  const only = process.env.MODELS?.split(',').filter(Boolean);
  for (const m of MODELS) {
    if (only && !only.includes(m.key)) continue;
    try {
      if (await buildModel(m, manifest)) changed = true;
    } catch (e) {
      errors.push(`${m.key}: ${e.message}`);  // the other model can still be published
      console.error(`${m.key} failed:`, e);
    }
  }
  if (changed) {
    writeAtomic(file, JSON.stringify({
      format: FORMAT,
      generated: new Date().toISOString(),
      attribution: 'Weather data by Open-Meteo.com (CC BY 4.0), from Météo-France AROME HD, DWD ICON-EU, ECMWF IFS and DWD EWAM; '
        + 'currents generated using E.U. Copernicus Marine Service information (Mercator Ocean SMOC)',
      ...manifest,
    }));
    fs.writeFileSync(path.join(SITE, '.nojekyll'), '');
  }
  // publish also when the live site is behind, e.g. after a failed deploy or when Pages was
  // only just switched on
  if (!changed && process.env.PAGES_URL) {
    const live = await fetch(`${process.env.PAGES_URL}/latest.json`, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (live?.generated !== readJson(file)?.generated) {
      console.error('the published site is behind: publishing again');
      changed = true;
    }
  }
  console.log(`changed=${changed}`);
  if (errors.length && !changed) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
