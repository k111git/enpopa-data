// DWD's ICON-EU on its native grid, as Open-Meteo stores it since 30 November 2026 (dwd_icon_eu_native):
// one dimension of triangular cells, whose centres are in the model's static coordinates.om (lat and
// lon, one value per cell). Before that Open-Meteo had it on a regular 0.0625° grid (dwd_icon_eu); the
// prepared files stay on that grid, and the cells are interpolated onto it here.

import { OmDataType, OmFileReader, OmHttpBackend } from '@openmeteo/file-reader';

const NEAREST = 4;    // cell centres each grid point is drawn from
const MARGIN = 0.3;   // degrees around the area in which cells are looked at (cells are ~6.5 km apart)
const MERGE = 2048;   // read cells this close together in one range

async function readCoordinates(url) {
  const reader = await OmFileReader.create(new OmHttpBackend({ url, eTagValidation: false }));
  try {
    return await Promise.all(['lat', 'lon'].map(async (name) => {
      const v = await reader.getChildByName(name);
      try {
        const [, n] = v.getDimensions();
        return await v.read({ type: OmDataType.FloatArray, ranges: [{ start: 0, end: 1 }, { start: 0, end: n }] });
      } finally { v.dispose(); }
    }));
  } finally { reader.dispose(); }
}

// Inverse-distance-squared weights of the NEAREST cell centres for each point of the regular grid (ny
// rows from lat0 northwards in steps of dlat, nx columns from lon0 eastwards in steps of dlon, row 0 in
// the south as in the prepared files). Same shape as gaussian.mjs' regridPlan, so regrid() applies:
// the ranges [start, end) of cells to read, and for each grid point the indices (into the ranges'
// values laid end to end) and weights of its cells.
export function nativePlan(lat, lon, { lat0, lon0, dlat, dlon, ny, nx }) {
  const s = lat0 - MARGIN, n = lat0 + (ny - 1) * dlat + MARGIN, w = lon0 - MARGIN, e = lon0 + (nx - 1) * dlon + MARGIN;
  const B = 0.1, bny = Math.ceil((n - s) / B), bnx = Math.ceil((e - w) / B);
  const buckets = Array.from({ length: bny * bnx }, () => []);
  for (let i = 0; i < lat.length; i++) {
    if (lat[i] < s || lat[i] >= n || lon[i] < w || lon[i] >= e) continue;
    buckets[Math.floor((lat[i] - s) / B) * bnx + Math.floor((lon[i] - w) / B)].push(i);
  }
  const cells = ny * nx, near = new Int32Array(NEAREST * cells), w8 = new Float32Array(NEAREST * cells);
  for (let y = 0; y < ny; y++) {
    const la = lat0 + y * dlat, kx = Math.cos(la * Math.PI / 180), by = Math.floor((la - s) / B);
    for (let x = 0; x < nx; x++) {
      const lo = lon0 + x * dlon, bx = Math.floor((lo - w) / B);
      const best = [];  // [d2, cell]; two buckets (0.2°) around hold the nearest few, cells being ~0.06° apart
      for (let j = Math.max(0, by - 2); j <= Math.min(bny - 1, by + 2); j++) {
        for (let k = Math.max(0, bx - 2); k <= Math.min(bnx - 1, bx + 2); k++) {
          for (const i of buckets[j * bnx + k]) {
            const dy = lat[i] - la, dx = (lon[i] - lo) * kx;
            best.push([dy * dy + dx * dx, i]);
          }
        }
      }
      if (best.length < NEAREST) throw new Error('nativePlan: too few cells near the area');
      best.sort((a, b) => a[0] - b[0]);
      const c = y * nx + x, pick = best.slice(0, NEAREST);
      if (pick[0][0] < 1e-12) pick.forEach((p, q) => { p[0] = q ? Infinity : 1; });  // on a centre: that cell alone
      const inv = pick.map(([d2]) => (d2 === Infinity ? 0 : 1 / d2)), sum = inv.reduce((a, b) => a + b);
      pick.forEach(([, i], q) => { near[NEAREST * c + q] = i; w8[NEAREST * c + q] = inv[q] / sum; });
    }
  }
  // the cells used, in ranges, and where each lands in the values read
  const used = [...new Set(near)].sort((a, b) => a - b), ranges = [];
  for (const i of used) {
    const last = ranges[ranges.length - 1];
    if (last && i - last.end < MERGE) last.end = i + 1; else ranges.push({ start: i, end: i + 1 });
  }
  const at = new Map();
  let size = 0;
  for (const r of ranges) {
    for (let i = r.start; i < r.end; i++) at.set(i, size + i - r.start);
    size += r.end - r.start;
  }
  return { ranges, size, idx: Int32Array.from(near, (i) => at.get(i)), w: w8, cells, nearest: NEAREST };
}

export async function iconPlan(url, grid) {
  const [lat, lon] = await readCoordinates(url);
  return nativePlan(lat, lon, grid);
}
