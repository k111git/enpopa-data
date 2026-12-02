# enpopa-data

Prepared wind, waves and currents for the [enpopa](https://github.com/k111git/enpopa) app, published on GitHub Pages at
<https://k111git.github.io/enpopa-data/>.

The app's area is small, but Open-Meteo's files each cover all of France or Europe for one forecast hour,
so reading the area out of them directly takes hundreds of requests and about 100 MB per run. A scheduled job
here does that once per new run and publishes the result compactly:

| Model | Area grid | Hours per run | Per hour | Whole run |
|---|---|---|---|---|
| AROME HD (Météo-France, 1.3 km) | 561 × 1001 | 52 | ~0.5 MB | ~26 MB |
| ICON-EU (DWD, 7 km) | 91 × 161 | 93 | ~20 KB | ~2 MB |
| ECMWF IFS (9 km, on a 0.1° grid) | 57 × 101 | 125 (00/12 UTC only, to +240 h) | ~9 KB | ~1.1 MB |
| EWAM waves (DWD, 0.05° × 0.1°) | 113 × 101 | 79 | ~40 KB | ~3 MB |
| SMOC currents (Copernicus Marine, 1/12°) | 68 × 121 | 264 | ~5 KB | ~1.3 MB |

The values are the same as on Open-Meteo, at the steps it stores them in:

- **Wind** (AROME HD, ICON-EU, ECMWF IFS): u, v and gusts at 10 m, 0.1 m/s.
- **ECMWF IFS** (`ecmwf_ifs`, the 9 km HRES; runs at 00 and 12 UTC to +360 h, at 06 and 18 UTC to +144 h, hourly
  to +90 h and then 3- and 6-hourly; only the 00/12 UTC runs are prepared, up to +240 h, the 10 days the app
  shows): Open-Meteo stores it on ECMWF's own octahedral reduced Gaussian grid
  (O1280), one dimension of points latitude by latitude, rather than a regular lat/lon grid. `gaussian.mjs`
  interpolates it bilinearly onto a regular 0.1° grid (along the two Gaussian latitudes either side, then
  between them); `rows` and `cols` in the manifest are of a global 0.1° grid starting at 90° S and 180° W. The land
  mask is water where at least half the interpolation weight falls on water points. The app reads ECMWF only
  from these files: it has no regular grid on Open-Meteo to fall back to.
- **Waves** (EWAM, runs at 00 and 12 UTC to +78 h): height (0.02 m), period (0.05 s) and direction they come from (1°), for the
  total sea, the swell and the wind waves. Land is nodata. The app reads the total sea (the first three variables) for
  its wave layer, routing and calibration; swell and wind waves aren't used yet.
- **Currents** (SMOC, `smoc`: Copernicus Marine's global Surface Merged Ocean Currents from Mercator Ocean, which
  Open-Meteo mirrors as `meteofrance_currents`; one run a day at 00 UTC, out around 12 UTC, from 24 h before it
  to +240 h): u and v of the surface current, eastward and northward (0.05 m/s). It is the total current at the
  surface: the ocean model's, the tide's and the drift of the waves. Land is nodata. Row 0 of the source grid is at
  80° S and column 0 at 180° W, as in Copernicus' own files; Open-Meteo's metadata puts the cells half a step
  further north-east, which its values don't bear out (`lat0`/`lon0` in the manifest follow Copernicus). The app
  uses them for its Currents layer and in routing.

## How it works

`.github/workflows/prepare.yml` runs every 10 minutes (GitHub often starts scheduled jobs a few minutes late, and
under load may skip one):

1. `build.mjs` looks up the newest complete run of each model (AROME HD, ICON-EU, ECMWF IFS, EWAM, SMOC) on Open-Meteo's open-data bucket.
2. For a run it hasn't built yet, it reads the area (38.4–44.0° N, 0–10° E) out of every hour's `.om` file and writes one
   file per hour, plus the land mask once. ECMWF IFS (reduced Gaussian grid, `gaussian.mjs`) and ICON-EU (DWD's
   native triangular grid since 30 November 2026, `dwd_icon_eu_native`, `icon.mjs`) are interpolated onto regular
   grids; ICON-EU onto the 0.0625° grid Open-Meteo had it on before, so its files are unchanged.
3. If anything changed, or the live site differs from the built one, the site is published on GitHub Pages. The newest two runs of each model are kept, so a download
   that is under way when a new run arrives can finish.

The site folder is kept between runs in the Actions cache, so an unchanged run costs about half a minute.
If the cache is gone, the next run simply builds the newest run again (about 2 minutes).

## Files

- `latest.json`: the manifest. For each model, the grid (`rows`, `cols` of Open-Meteo's grid, `ny`, `nx`, and
  `lat0`, `lon0`, `dlat`, `dlon` of the south-west cell and the spacing), `variables` with their `scales` (value =
  stored / scale; `scale` too where all are the same), `nodata` and `runs` (newest first, each with `run` and `times` as Unix seconds, and when
  Open-Meteo `published` it).
- `<model>/<run>/<valid time>.bin`, e.g. `arome-hd/20261120T0600Z/20261120T1500Z.bin`: one forecast hour. Raw
  deflate of each variable's int16 grid in turn (rows south to north), coded as the difference from
  `left + below − below-left`, zigzag-mapped, low bytes then high bytes. See `encode()` in `build.mjs` and
  `decode()` in the app's `web/engine/prepared.js`.
- `<model>/mask.bin` (wind models): raw deflate of one byte per grid cell, 1 = water.

The app checks the manifest against its own grid. If the area or format changed, or the files are missing or
more than about 2 hours behind Open-Meteo, it reads Open-Meteo directly as before. When changing `WINDOW` here,
change it in the app's `web/engine/models.js` too.

## Setup

- Settings → Pages → Build and deployment → Source: **GitHub Actions**.
- Run it once by hand: Actions → Prepare wind → Run workflow.

Locally: `npm ci && node build.mjs site`. `MODELS=smoc,ewam node build.mjs site` builds only those models.

## Licence

The forecast data is from [Open-Meteo](https://open-meteo.com) (CC BY 4.0), based on Météo-France AROME HD,
DWD ICON-EU, ECMWF IFS (ECMWF open data, CC BY 4.0) and DWD EWAM. The currents are generated using E.U. Copernicus Marine Service information
(GLOBAL_ANALYSISFORECAST_PHY_001_024, SMOC; [doi:10.48670/moi-00016](https://doi.org/10.48670/moi-00016)), whose
licence allows free use, also commercial, with that attribution.
