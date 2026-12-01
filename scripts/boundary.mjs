// The edge of the model: the municipal boundary, pushed out a little where it would cut things in two.
// The official line often runs a few metres off a road or through a building: cut there, buildings float over
// the plinth and streets are sliced lengthwise. So, on a 1 m raster of the municipality:
//   - buildings of the Cadastre that the line cuts are added whole
//   - streets that run along the line (within 30 m, roughly parallel) are added with their pavements
//   - roundabouts near the line are added whole
// then the gaps between the boundary and what was added are closed (only near what was added, so the rest of
// the line keeps its shape), and the outline is traced again. The caller smooths it like the original.
import { contours } from 'd3-contour';

const RES = 1;
const NEAR_LINE = 30; // m: streets this close to the line and parallel to it
const STREET_R = 8; // m: half width of a street with its pavements
const CLOSE_R = 16; // m: gaps closed between the line and what was added

function pointInRings(x, y, rings) {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length / 2 - 1; i < r.length / 2; j = i++) {
      const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

// two-pass chamfer distance (in metres) to the cells where src is 1, capped
function distance(src, w, h, cap) {
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = src[i] ? 0 : cap;
  const D1 = RES, D2 = RES * Math.SQRT2;
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const i = r * w + c;
    let v = d[i];
    if (c > 0) v = Math.min(v, d[i - 1] + D1);
    if (r > 0) {
      v = Math.min(v, d[i - w] + D1);
      if (c > 0) v = Math.min(v, d[i - w - 1] + D2);
      if (c < w - 1) v = Math.min(v, d[i - w + 1] + D2);
    }
    d[i] = v;
  }
  for (let r = h - 1; r >= 0; r--) for (let c = w - 1; c >= 0; c--) {
    const i = r * w + c;
    let v = d[i];
    if (c < w - 1) v = Math.min(v, d[i + 1] + D1);
    if (r < h - 1) {
      v = Math.min(v, d[i + w] + D1);
      if (c < w - 1) v = Math.min(v, d[i + w + 1] + D2);
      if (c > 0) v = Math.min(v, d[i + w - 1] + D2);
    }
    d[i] = v;
  }
  return d;
}

/**
 * @param polys boundary as [poly: [ring: flat [x, y, x, y...]]] (UTM)
 * @param frame { minE, minN, maxE, maxN }
 * @param buildings [rings: flat arrays] (UTM)
 * @param axes street axes [[x, y], ...]
 * @param roundabouts [{ c: [x, y], r }]
 * @returns polygons as [poly: [ring: [[x, y], ...]]], or null if nothing changed
 */
export function extendBoundary(polys, frame, buildings, axes, roundabouts, log) {
  const w = Math.round((frame.maxE - frame.minE) / RES), h = Math.round((frame.maxN - frame.minN) / RES);
  const X = (c) => frame.minE + (c + 0.5) * RES, Y = (r) => frame.maxN - (r + 0.5) * RES;
  const cellOf = (x, y) => { const c = Math.floor((x - frame.minE) / RES), r = Math.floor((frame.maxN - y) / RES); return c < 0 || r < 0 || c >= w || r >= h ? -1 : r * w + c; };
  // the municipality (scanline fill of each polygon)
  const muni = new Uint8Array(w * h);
  const fill = (rings, set) => {
    let y0 = Infinity, y1 = -Infinity;
    for (const r of rings) for (let i = 1; i < r.length; i += 2) { y0 = Math.min(y0, r[i]); y1 = Math.max(y1, r[i]); }
    const xs = [];
    for (let row = Math.max(0, Math.floor((frame.maxN - y1) / RES)); row <= Math.min(h - 1, Math.ceil((frame.maxN - y0) / RES)); row++) {
      const y = Y(row);
      xs.length = 0;
      for (const r of rings) for (let i = 0, j = r.length / 2 - 1; i < r.length / 2; j = i++) {
        const yi = r[i * 2 + 1], yj = r[j * 2 + 1];
        if ((yi > y) !== (yj > y)) xs.push(r[i * 2] + ((y - yi) / (yj - yi)) * (r[j * 2] - r[i * 2]));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - frame.minE) / RES - 0.5)), c1 = Math.min(w - 1, Math.floor((xs[k + 1] - frame.minE) / RES - 0.5));
        for (let c = c0; c <= c1; c++) set(row * w + c);
      }
    }
  };
  for (const poly of polys) fill(poly, (i) => { muni[i] = 1; });
  const inMuni = (x, y) => { const i = cellOf(x, y); return i >= 0 && muni[i] === 1; };

  // the boundary as segments in 50 m buckets: distance and direction of the line near a point
  const segs = [], B = 50, buckets = new Map();
  for (const poly of polys) for (const r of poly) for (let i = 0, n = r.length / 2; i < n; i++) {
    const a = [r[i * 2], r[i * 2 + 1]], b = [r[((i + 1) % n) * 2], r[((i + 1) % n) * 2 + 1]];
    const s = { a, b };
    segs.push(s);
    for (let t = 0; t <= 1; t += 0.25) {
      const kx = Math.floor((a[0] + (b[0] - a[0]) * t) / B), ky = Math.floor((a[1] + (b[1] - a[1]) * t) / B);
      const k = kx + ',' + ky;
      (buckets.get(k) || buckets.set(k, new Set()).get(k)).add(s);
    }
  }
  const lineNear = (p) => {
    let best = null, bd = Infinity;
    const kx = Math.floor(p[0] / B), ky = Math.floor(p[1] / B);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const s of buckets.get(kx + dx + ',' + (ky + dy)) || []) {
      const vx = s.b[0] - s.a[0], vy = s.b[1] - s.a[1], L2 = vx * vx + vy * vy || 1e-9;
      const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * vx + (p[1] - s.a[1]) * vy) / L2));
      const d = Math.hypot(p[0] - s.a[0] - vx * t, p[1] - s.a[1] - vy * t);
      if (d < bd) { bd = d; best = { d, ux: vx / Math.sqrt(L2), uy: vy / Math.sqrt(L2) }; }
    }
    return best;
  };

  const add = new Uint8Array(w * h);
  const disk = (x, y, rad) => {
    const c0 = Math.max(0, Math.floor((x - rad - frame.minE) / RES)), c1 = Math.min(w - 1, Math.ceil((x + rad - frame.minE) / RES));
    const r0 = Math.max(0, Math.floor((frame.maxN - y - rad) / RES)), r1 = Math.min(h - 1, Math.ceil((frame.maxN - y + rad) / RES));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (Math.hypot(X(c) - x, Y(r) - y) <= rad) add[r * w + c] = 1;
  };
  // buildings cut by the line
  let nb = 0;
  for (const rings of buildings) {
    const r = rings[0];
    let inn = 0, out = 0;
    for (let i = 0; i < r.length; i += 2) inMuni(r[i], r[i + 1]) ? inn++ : out++;
    if (inn && out) { fill(rings, (i) => { add[i] = 1; }); nb++; }
  }
  // streets along the line
  let ns = 0;
  for (const line of axes) for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.1) continue;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    for (let s = 0; s <= len; s += 2) {
      const p = [a[0] + ux * s, a[1] + uy * s];
      const q = lineNear(p);
      if (!q || q.d > NEAR_LINE || Math.abs(ux * q.ux + uy * q.uy) < 0.8) continue;
      disk(p[0], p[1], STREET_R);
      ns++;
    }
  }
  // roundabouts near the line
  let nr = 0;
  for (const q of roundabouts) {
    const l = lineNear(q.c);
    if (l && l.d < q.r + NEAR_LINE) { disk(q.c[0], q.c[1], q.r + STREET_R); nr++; }
  }
  let added = 0;
  for (let i = 0; i < w * h; i++) if (add[i] && !muni[i]) added++;
  log(`  boundary: ${nb} buildings cut, ${ns} street samples along it, ${nr} roundabouts; +${(added / 1e4).toFixed(2)} ha`);
  if (!added) return null;

  // close the gaps between the line and what was added, only around what was added
  const union = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) union[i] = muni[i] | add[i];
  const dOut = distance(union, w, h, 1e4);
  const dil = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) dil[i] = dOut[i] <= CLOSE_R ? 0 : 1; // 1 = outside the dilation
  const dIn = distance(dil, w, h, 1e4); // distance to the outside of the dilation
  const dAdd = distance(add, w, h, 1e4);
  const mask = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = muni[i] || add[i] || (dIn[i] > CLOSE_R && dAdd[i] < CLOSE_R + 4) ? 1 : 0;

  // trace the outline (cell centres), keep the big pieces
  const [mp] = contours().size([w, h]).thresholds([0.5])(mask);
  const out = [];
  for (const poly of mp.coordinates) {
    const rings = poly.map((ring) => ring.map(([gx, gy]) => [frame.minE + gx * RES, frame.maxN - gy * RES]));
    let area = 0;
    const r0 = rings[0];
    for (let i = 0, j = r0.length - 1; i < r0.length; j = i++) area += (r0[j][0] - r0[i][0]) * (r0[j][1] + r0[i][1]) / 2;
    if (Math.abs(area) < 1e4) continue;
    out.push(rings.filter((r, k) => {
      if (!k) return true;
      let a = 0;
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]) / 2;
      return Math.abs(a) >= 1e3; // drop pinholes
    }));
  }
  return out;
}

export { pointInRings };
