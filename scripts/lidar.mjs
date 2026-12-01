// LiDAR-derived roofs and trees.
// Sources (ICGC, open data):
//   Surface model (DSM) and terrain model (DTM) from the AMB LiDAR flight 2022, 25 cm, Cloud Optimized GeoTIFF.
//     We read the 1 m overview of just our frame with HTTP range requests (geotiff.js).
//   Infrared orthophoto (WMS): in false colour (NIR, R, G) the vegetation index is NDVI = (NIR - R) / (NIR + R).
// nDSM = DSM - DTM gives the height of everything above the ground: buildings, trees, cars, walls.
import fs from 'node:fs';
import path from 'node:path';
import { fromUrl } from 'geotiff';
import { PNG } from 'pngjs';

export const DSM_URL = 'https://datacloud.icgc.cat/datacloud/model-superficies/tif_unzip/model-superficies-lidar-amb-25cm-2022-2022.tif';
export const DTM_URL = 'https://datacloud.icgc.cat/datacloud/model-elevacions-terreny/tif_unzip/model-elevacions-terreny-lidar-amb-25cm-2022-2022.tif';
const IRC_WMS = 'https://geoserveis.icgc.cat/servei/catalunya/orto-territorial/wms';
const IRC_LAYER = 'ortofoto_infraroig_2022'; // same year as the LiDAR flight
export const RES = 1; // m per cell
const OVERVIEW_RES = [0.25, 0.5, 1, 2, 4];

// ---------- rasters ----------
// A grid over the frame: cell (c, r) covers easting minE + c .. +1, northing maxN - r - 1 .. maxN - r.
export function grid(frame) {
  const w = Math.round((frame.maxE - frame.minE) / RES), h = Math.round((frame.maxN - frame.minN) / RES);
  return {
    w, h,
    col: (x) => Math.floor((x - frame.minE) / RES),
    row: (y) => Math.floor((frame.maxN - y) / RES),
    x: (c) => frame.minE + (c + 0.5) * RES,
    y: (r) => frame.maxN - (r + 0.5) * RES,
  };
}

async function readCog(url, frame, cache, log) {
  const g = grid(frame);
  if (fs.existsSync(cache) && fs.statSync(cache).size === g.w * g.h * 4) return new Float32Array(fs.readFileSync(cache).buffer.slice(0));
  log('  reading', path.basename(url), 'at', RES, 'm');
  const tif = await fromUrl(url, { allowFullFile: false });
  const img = await tif.getImage(OVERVIEW_RES.indexOf(RES));
  const full = await tif.getImage(0);
  const [ox, oy] = full.getOrigin();
  const res = full.getResolution()[0] * (full.getWidth() / img.getWidth());
  if (Math.abs(res - RES) > 1e-3) throw new Error('unexpected overview resolution ' + res);
  const x0 = Math.round((frame.minE - ox) / RES), y0 = Math.round((oy - frame.maxN) / RES);
  const [band] = await img.readRasters({ window: [x0, y0, x0 + g.w, y0 + g.h], interleave: false });
  const out = Float32Array.from(band);
  fs.writeFileSync(cache, Buffer.from(out.buffer));
  return out;
}

// NDVI from the infrared orthophoto, as a 0..255 byte per cell (128 = 0).
async function readNdvi(frame, cache, log) {
  const g = grid(frame);
  if (fs.existsSync(cache) && fs.statSync(cache).size === g.w * g.h) return new Uint8Array(fs.readFileSync(cache));
  log('  reading infrared orthophoto (WMS)');
  const out = new Uint8Array(g.w * g.h);
  const T = 2000;
  for (let ty = 0; ty < g.h; ty += T) for (let tx = 0; tx < g.w; tx += T) {
    const tw = Math.min(T, g.w - tx), th = Math.min(T, g.h - ty);
    const minE = frame.minE + tx * RES, maxN = frame.maxN - ty * RES;
    const url = `${IRC_WMS}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${IRC_LAYER}&STYLES=&CRS=EPSG:25831`
      + `&BBOX=${minE},${maxN - th * RES},${minE + tw * RES},${maxN}&WIDTH=${tw}&HEIGHT=${th}&FORMAT=image/png`;
    let png;
    for (let i = 0; i < 3 && !png; i++) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        png = PNG.sync.read(Buffer.from(await res.arrayBuffer()));
      } catch (e) { log('   retry', e.message); await new Promise((r) => setTimeout(r, 3000)); }
    }
    if (!png) throw new Error('infrared orthophoto failed');
    for (let r = 0; r < th; r++) for (let c = 0; c < tw; c++) {
      const i = (r * png.width + c) * 4;
      const nir = png.data[i], red = png.data[i + 1];
      const ndvi = (nir - red) / (nir + red + 1);
      out[(ty + r) * g.w + tx + c] = Math.max(0, Math.min(255, Math.round(128 + ndvi * 127)));
    }
  }
  fs.writeFileSync(cache, out);
  return out;
}

export async function loadLidar(frame, rawDir, log) {
  const dsm = await readCog(DSM_URL, frame, path.join(rawDir, 'dsm-1m.f32'), log);
  const dtm = await readCog(DTM_URL, frame, path.join(rawDir, 'dtm-1m.f32'), log);
  const ndvi = await readNdvi(frame, path.join(rawDir, 'ndvi-1m.u8'), log);
  const g = grid(frame);
  // fill nodata in the terrain with the 5 m model is not needed inside the AMB; just mark it
  for (let i = 0; i < dtm.length; i++) {
    if (!(dtm[i] > -100)) dtm[i] = NaN;
    if (!(dsm[i] > -100)) dsm[i] = NaN;
  }
  return { g, dsm, dtm, ndvi };
}

// ---------- polygon rasterisation (cell centres inside the polygon, even-odd over all rings) ----------
export function cellsInPolygon(rings, g) {
  let minY = Infinity, maxY = -Infinity;
  for (const r of rings) for (let i = 1; i < r.length; i += 2) { minY = Math.min(minY, r[i]); maxY = Math.max(maxY, r[i]); }
  const out = [];
  const r0 = Math.max(0, g.row(maxY)), r1 = Math.min(g.h - 1, g.row(minY));
  for (let row = r0; row <= r1; row++) {
    const y = g.y(row);
    const xs = [];
    for (const r of rings) {
      for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
        const yi = r[i + 1], yj = r[j + 1];
        if ((yi > y) !== (yj > y)) xs.push(r[i] + ((y - yi) / (yj - yi)) * (r[j] - r[i]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - g.x(0)) / RES)), c1 = Math.min(g.w - 1, Math.floor((xs[k + 1] - g.x(0)) / RES));
      for (let c = c0; c <= c1; c++) out.push(row * g.w + c);
    }
  }
  return out;
}

// ---------- roof fitting ----------
const quantile = (arr, q) => {
  const a = Float64Array.from(arr).sort();
  return a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : NaN;
};
function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo.at(-2), lo.at(-1), q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.reverse()) { while (up.length >= 2 && cross(up.at(-2), up.at(-1), q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
// minimum-area bounding rectangle: axis angle, centre and half extents (u along the axis, v across)
function minRect(ring) {
  const pts = [];
  for (let i = 0; i < ring.length; i += 2) pts.push([ring[i], ring[i + 1]]);
  const hull = convexHull(pts);
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const th = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const ux = Math.cos(th), uy = Math.sin(th);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy, v = -x * uy + y * ux;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) {
      const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
      best = { area, ux, uy, cx: uc * ux - vc * uy, cy: uc * uy + vc * ux, hu: (u1 - u0) / 2, hv: (v1 - v0) / 2 };
    }
  }
  // make u the long axis
  if (best.hv > best.hu) best = { ...best, ux: -best.uy, uy: best.ux, hu: best.hv, hv: best.hu };
  return best;
}
// least squares z = a + b t
function linfit(t, z) {
  let n = t.length, st = 0, sz = 0, stt = 0, stz = 0;
  for (let i = 0; i < n; i++) { st += t[i]; sz += z[i]; stt += t[i] * t[i]; stz += t[i] * z[i]; }
  const den = n * stt - st * st;
  const b = den > 1e-9 ? (n * stz - st * sz) / den : 0, a = (sz - b * st) / n;
  let e = 0;
  for (let i = 0; i < n; i++) e += (z[i] - a - b * t[i]) ** 2;
  return { a, b, rmse: Math.sqrt(e / n) };
}
function robustFit(t, z) {
  let f = linfit(t, z);
  const keep = [];
  const lim = Math.max(0.8, 2.5 * f.rmse);
  for (let i = 0; i < t.length; i++) if (Math.abs(z[i] - f.a - f.b * t[i]) <= lim) keep.push(i);
  if (keep.length >= 8 && keep.length < t.length) f = linfit(keep.map((i) => t[i]), keep.map((i) => z[i]));
  return f;
}

// Returns { ground, roof } for one building part. roof: null (no LiDAR data), or
//   { t: 0, z }                       flat roof at absolute height z
//   { t: 1, z, s, nx, ny, px, py }    gable: z - s * |d|, d = n · (p - p0)  (ridge through p0, across n)
//   { t: 2, z, s, nx, ny, px, py }    shed:  z + s * d
export function fitPart(rings, lidar) {
  const { g, dsm, dtm } = lidar;
  const cells = cellsInPolygon(rings, g);
  if (cells.length < 4) return null;
  const grounds = [];
  for (const i of cells) if (Number.isFinite(dtm[i])) grounds.push(dtm[i]);
  if (grounds.length < 4) return null;
  const ground = quantile(grounds, 0.1);
  const xs = [], ys = [], zs = [];
  for (const i of cells) {
    const z = dsm[i];
    if (!Number.isFinite(z) || z - ground < 1.8) continue;
    xs.push(g.x(i % g.w)); ys.push(g.y(Math.floor(i / g.w))); zs.push(z);
  }
  if (zs.length < Math.max(4, cells.length * 0.35)) return { ground, roof: null }; // mostly empty: built after 2022 or demolished
  const flatZ = quantile(zs, 0.6);
  let flatE = 0;
  for (const z of zs) flatE += (z - flatZ) ** 2;
  flatE = Math.sqrt(flatE / zs.length);
  const rect = minRect(rings[0]);
  const area = rect.hu * rect.hv * 4;
  let best = { t: 0, z: flatZ, rmse: flatE };
  if (zs.length >= 16 && rings.length === 1 && area < 3000 && flatE > 0.35) {
    const cand = [];
    for (const axis of ['v', 'u']) {
      // normal of the ridge: across the long axis (v) or along it (u)
      const nx = axis === 'v' ? -rect.uy : rect.ux, ny = axis === 'v' ? rect.ux : rect.uy;
      const half = axis === 'v' ? rect.hv : rect.hu;
      const d = xs.map((x, i) => nx * (x - rect.cx) + ny * (ys[i] - rect.cy));
      const gab = robustFit(d.map(Math.abs), zs);
      if (-gab.b > 0.15 && -gab.b < 1.5) cand.push({ t: 1, z: gab.a, s: -gab.b, nx, ny, rmse: gab.rmse, eave: gab.a + gab.b * half });
      const shed = robustFit(d, zs);
      if (Math.abs(shed.b) > 0.15 && Math.abs(shed.b) < 1.2) cand.push({ t: 2, z: shed.a, s: shed.b, nx, ny, rmse: shed.rmse, eave: shed.a - Math.abs(shed.b) * half });
    }
    for (const c of cand) {
      if (c.eave - ground < 2.2) continue;
      if (c.rmse < best.rmse * (c.t === 2 ? 0.6 : 0.65) && c.rmse < (best.t === 0 ? Infinity : best.rmse)) best = { ...c, px: rect.cx, py: rect.cy };
    }
  }
  return { ground, roof: best };
}

// ---------- trees ----------
// Vegetation cells higher than 2.5 m that are not buildings; tree tops are local maxima of the smoothed canopy,
// crowns are the cells nearest to each top.
export function detectTrees(lidar, buildingMask, log) {
  const { g, dsm, dtm, ndvi } = lidar;
  const { w, h } = g;
  const NDVI_MIN = 128 + Math.round(0.12 * 127);
  const chm = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const v = dsm[i] - dtm[i];
    chm[i] = Number.isFinite(v) && v > 2.5 && v < 40 && ndvi[i] >= NDVI_MIN && !buildingMask[i] ? v : 0;
  }
  // 3x3 mean over canopy cells
  const sm = new Float32Array(w * h);
  for (let r = 1; r < h - 1; r++) for (let c = 1; c < w - 1; c++) {
    const i = r * w + c;
    if (!chm[i]) continue;
    let s = 0, n = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const v = chm[i + dr * w + dc]; if (v) { s += v; n++; } }
    sm[i] = n >= 4 ? s / n : 0;
  }
  const tops = [];
  for (let r = 4; r < h - 4; r++) for (let c = 4; c < w - 4; c++) {
    const i = r * w + c, v = sm[i];
    if (v < 3) continue;
    const rad = v < 8 ? 2 : v < 15 ? 3 : 4;
    let isMax = true;
    for (let dr = -rad; dr <= rad && isMax; dr++) for (let dc = -rad; dc <= rad; dc++) {
      if ((dr || dc) && dr * dr + dc * dc <= rad * rad) {
        const u = sm[i + dr * w + dc];
        if (u > v || (u === v && (dr < 0 || (dr === 0 && dc < 0)))) { isMax = false; break; }
      }
    }
    if (isMax) tops.push(i);
  }
  // crowns: assign canopy cells to the nearest top within 9 m (via a coarse bucket grid)
  const B = 10, bw = Math.ceil(w / B), bucket = new Map();
  tops.forEach((i, k) => { const key = Math.floor((i % w) / B) + Math.floor(Math.floor(i / w) / B) * bw; (bucket.get(key) || bucket.set(key, []).get(key)).push(k); });
  const area = new Uint32Array(tops.length);
  for (let i = 0; i < w * h; i++) {
    if (!chm[i]) continue;
    const c = i % w, r = Math.floor(i / w), bc = Math.floor(c / B), br = Math.floor(r / B);
    let best = -1, bd = 81;
    for (let y = br - 1; y <= br + 1; y++) for (let x = bc - 1; x <= bc + 1; x++) {
      for (const k of bucket.get(x + y * bw) || []) {
        const t = tops[k], d = ((t % w) - c) ** 2 + (Math.floor(t / w) - r) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
    }
    if (best >= 0) area[best]++;
  }
  const trees = [];
  tops.forEach((i, k) => {
    const c = i % w, r = Math.floor(i / w);
    const ht = chm[i] || sm[i];
    const rad = Math.max(1.2, Math.min(9, Math.sqrt(area[k] / Math.PI) * 1.05));
    if (area[k] < 3) return;
    trees.push([g.x(c), g.y(r), dtm[i], ht, rad]);
  });
  log(`  ${trees.length} trees`);
  return trees;
}
