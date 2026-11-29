// ECMWF's octahedral reduced Gaussian grid (O1280 for the IFS at 9 km), as Open-Meteo stores it: one
// dimension of points, latitude by latitude from the north pole to the south pole, each latitude
// starting at 0° E and going east in equal steps. The i-th latitude from either pole (1-based, up to N)
// has 4 i + 16 points. The latitudes are the Gaussian ones, the roots of the Legendre polynomial of
// degree 2 N.

// Gaussian latitudes, north to south (degrees), by Newton's method on P_2N
export function gaussianLatitudes(N) {
  const n = 2 * N, lats = new Float64Array(n);
  for (let i = 0; i < N; i++) {
    let x = Math.cos(Math.PI * (i + 0.75) / (n + 0.5));  // first guess, close to the root
    for (let it = 0; it < 100; it++) {
      let p0 = 1, p1 = x;
      for (let k = 2; k <= n; k++) [p0, p1] = [p1, ((2 * k - 1) * x * p1 - (k - 1) * p0) / k];
      const dx = p1 / (n * (x * p1 - p0) / (x * x - 1));
      x -= dx;
      if (Math.abs(dx) < 1e-15) break;
    }
    lats[i] = Math.asin(x) * 180 / Math.PI;
    lats[n - 1 - i] = -lats[i];
  }
  return lats;
}

// The grid: lats (north to south), and the count and offset of the points on each latitude
export function octahedral(N) {
  const n = 2 * N, count = new Int32Array(n), offset = new Int32Array(n);
  let total = 0;
  for (let r = 0; r < n; r++) {
    count[r] = 4 * (r < N ? r + 1 : n - r) + 16;
    offset[r] = total;
    total += count[r];
  }
  return { N, lats: gaussianLatitudes(N), count, offset, total };
}

// Bilinear interpolation from the Gaussian grid to a regular grid (ny rows from lat0 northwards in steps
// of dlat, nx columns from lon0 eastwards in steps of dlon, row 0 in the south as in the prepared files):
// linear in longitude along the Gaussian latitudes either side of the cell, then linear in latitude
// between them. Returns the ranges [start, end) of the one dimension to read, one per Gaussian latitude
// used, and for each target cell the four points (indices into the ranges' values laid end to end) and
// their weights. The area must not cross 0° E from the east (it holds for the app's 0–10° E).
export function regridPlan(g, { lat0, lon0, dlat, dlon, ny, nx }) {
  const span = new Map();  // gaussian latitude -> [first, last] point on it
  const raw = [];
  for (let y = 0; y < ny; y++) {
    const lat = lat0 + y * dlat;
    let r = 0;
    while (r + 1 < g.lats.length && g.lats[r + 1] >= lat) r++;  // lats[r] >= lat > lats[r + 1]
    const wlat = (g.lats[r] - lat) / (g.lats[r] - g.lats[r + 1]);  // weight of the southern one
    for (let x = 0; x < nx; x++) {
      const lon = ((lon0 + x * dlon) % 360 + 360) % 360;
      const cell = [wlat];
      for (const row of [r, r + 1]) {
        const f = lon / 360 * g.count[row], a = Math.floor(f);
        if (a + 1 >= g.count[row]) throw new Error('regridPlan: the area wraps past 0° E');
        const s = span.get(row);
        if (s) { s[0] = Math.min(s[0], a); s[1] = Math.max(s[1], a + 1); } else span.set(row, [a, a + 1]);
        cell.push(row, a, f - a);
      }
      raw.push(cell);
    }
  }
  const ranges = [], base = new Map();
  let at = 0;
  for (const row of [...span.keys()].sort((a, b) => a - b)) {
    const [a, b] = span.get(row);
    ranges.push({ start: g.offset[row] + a, end: g.offset[row] + b + 1 });
    base.set(row, at - a);
    at += b - a + 1;
  }
  const idx = new Int32Array(4 * raw.length), w = new Float32Array(4 * raw.length);
  raw.forEach(([wlat, rn, an, fn, rs, as, fs], k) => {
    idx.set([base.get(rn) + an, base.get(rn) + an + 1, base.get(rs) + as, base.get(rs) + as + 1], 4 * k);
    w.set([(1 - fn) * (1 - wlat), fn * (1 - wlat), (1 - fs) * wlat, fs * wlat], 4 * k);
  });
  return { ranges, size: at, idx, w, cells: raw.length };
}

// The target grid from the values of plan.ranges laid end to end; NaN in any of the four points gives NaN
export function regrid(plan, values) {
  const { idx, w } = plan, out = new Float32Array(plan.cells);
  for (let k = 0, j = 0; k < out.length; k++, j += 4) {
    out[k] = values[idx[j]] * w[j] + values[idx[j + 1]] * w[j + 1] + values[idx[j + 2]] * w[j + 2] + values[idx[j + 3]] * w[j + 3];
  }
  return out;
}
