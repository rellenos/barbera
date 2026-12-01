// Modelled ground: carriageway, pavements, green areas, sports pitches and pools as flat meshes,
// plus kerbs, pedestrian crossings and road markings.
//
// Classification on a 0.5 m grid:
//   private   = AMB urban blocks (U_ILLA_URBANA) and Catastro parcels
//   public    = everything else inside the municipality
//   kerbs     = MTM kerb / pavement-edge / road-edge lines, drawn as barriers
//   road      = flood fill of public cells from the road axes (E_EIX_*), never crossing a barrier;
//               where a road axis runs inside a parcel (rural roads), a band around the axis
//   pavement  = public cells that are not road, near blocks or buildings
//   green     = low vegetation (LiDAR height < 1.5 m, NDVI > 0.2) and OSM parks/grass, outside roads
//   pitch     = OSM sports pitches;  water = MTM pool rims (closed) and OSM water
// Each class is traced into polygons per 40 m tile (marching squares), simplified and triangulated.
import { contours } from 'd3-contour';
import earcut from 'earcut';

export const RES = 0.5;
export const TILE = 40; // m
const CLASS_NAMES = ['road', 'pavement', 'green', 'pitch', 'water']; // internal class ids 1..5
// Output layers, drawn bottom to top at the same height: a continuous base (pavement colour) under everything
// public or modelled, then road, green, pitch and water on top. Overlapping layers instead of separately traced
// classes means there can be no gaps or slivers where they meet.
export const CLASSES = ['base', 'road', 'green', 'pitch', 'water'];
const LAYER_TEST = [(v) => v !== 0, (v) => v === 1, (v) => v === 3, (v) => v === 4, (v) => v === 5];
const ROAD = 1, PAVE = 2, GREEN = 3, PITCH = 4, WATER = 5;
const PRIVATE = 1 << 0, BARRIER = 1 << 1, BUILDING = 1 << 2, SEED = 1 << 3, OUT = 1 << 4, BLOCK = 1 << 5;

function makeGrid(frame) {
  const w = Math.round((frame.maxE - frame.minE) / RES), h = Math.round((frame.maxN - frame.minN) / RES);
  return { w, h, minE: frame.minE, maxN: frame.maxN, flags: new Uint8Array(w * h), cls: new Uint8Array(w * h) };
}
const colOf = (g, x) => (x - g.minE) / RES;
const rowOf = (g, y) => (g.maxN - y) / RES;

// even-odd scanline fill of a polygon (rings: arrays of [x, y]); calls set(i) for each cell centre inside
function fillPolygon(g, rings, set) {
  let minY = Infinity, maxY = -Infinity;
  for (const r of rings) for (const p of r) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  const r0 = Math.max(0, Math.floor(rowOf(g, maxY))), r1 = Math.min(g.h - 1, Math.ceil(rowOf(g, minY)));
  const xs = [];
  for (let row = r0; row <= r1; row++) {
    const y = g.maxN - (row + 0.5) * RES;
    xs.length = 0;
    for (const r of rings) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const yi = r[i][1], yj = r[j][1];
        if ((yi > y) !== (yj > y)) xs.push(r[i][0] + ((y - yi) / (yj - yi)) * (r[j][0] - r[i][0]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil(colOf(g, xs[k]) - 0.5)), c1 = Math.min(g.w - 1, Math.floor(colOf(g, xs[k + 1]) - 0.5));
      for (let c = c0; c <= c1; c++) set(row * g.w + c);
    }
  }
}
// 4-connected ("supercover") line so a 4-connected flood fill can never slip through it
function drawLine(g, pts, set, half = 0) {
  for (let k = 1; k < pts.length; k++) {
    let x0 = colOf(g, pts[k - 1][0]), y0 = rowOf(g, pts[k - 1][1]);
    const x1 = colOf(g, pts[k][0]), y1 = rowOf(g, pts[k][1]);
    const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2) + 1;
    let pc = -1, pr = -1;
    for (let s = 0; s <= n; s++) {
      const c = Math.floor(x0 + ((x1 - x0) * s) / n), r = Math.floor(y0 + ((y1 - y0) * s) / n);
      if (c === pc && r === pr) continue;
      if (pc >= 0 && c !== pc && r !== pr) stamp(g, c, pr, half, set); // fill the corner
      stamp(g, c, r, half, set);
      pc = c; pr = r;
    }
  }
}
function stamp(g, c, r, half, set) {
  for (let dr = -half; dr <= half; dr++) for (let dc = -half; dc <= half; dc++) {
    const cc = c + dc, rr = r + dr;
    if (cc >= 0 && rr >= 0 && cc < g.w && rr < g.h) set(rr * g.w + cc);
  }
}
export const isClosed = (p) => p.length > 3 && Math.hypot(p[0][0] - p.at(-1)[0], p[0][1] - p.at(-1)[1]) < 0.05;

// Pedestrian crossings are drawn in the MTM as two parallel lines from kerb to kerb: pair them into quads.
export function pairCrossings(lines) {
  const segs = lines.filter((l) => l.length >= 2).map((l) => {
    const a = l[0], b = l.at(-1), dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    return { a, b, ux: dx / len, uy: dy / len, len, mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2, used: false };
  }).filter((s) => s.len > 1.5 && s.len < 40);
  const quads = [];
  for (const s of segs) {
    if (s.used) continue;
    let best = null, bd = Infinity;
    for (const t of segs) {
      if (t === s || t.used) continue;
      const dot = s.ux * t.ux + s.uy * t.uy;
      if (Math.abs(dot) < 0.95) continue;
      const ox = t.mx - s.mx, oy = t.my - s.my;
      const across = Math.abs(ox * -s.uy + oy * s.ux), along = Math.abs(ox * s.ux + oy * s.uy);
      if (across < 1.5 || across > 8 || along > Math.max(s.len, t.len) * 0.5) continue;
      if (across < bd) { bd = across; best = t; }
    }
    if (!best) continue;
    s.used = best.used = true;
    const flip = s.ux * best.ux + s.uy * best.uy < 0;
    const [c, d] = flip ? [best.a, best.b] : [best.b, best.a];
    quads.push([s.a, s.b, c, d]);
  }
  return quads;
}

// chamfer distance (in cells) to the nearest cell where src is true, capped
function distanceTo(g, src, cap) {
  const d = new Uint16Array(g.w * g.h).fill(cap);
  for (let i = 0; i < d.length; i++) if (src(i)) d[i] = 0;
  const { w, h } = g;
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const i = r * w + c;
    let v = d[i];
    if (c > 0) v = Math.min(v, d[i - 1] + 2);
    if (r > 0) { v = Math.min(v, d[i - w] + 2); if (c > 0) v = Math.min(v, d[i - w - 1] + 3); if (c < w - 1) v = Math.min(v, d[i - w + 1] + 3); }
    d[i] = v;
  }
  for (let r = h - 1; r >= 0; r--) for (let c = w - 1; c >= 0; c--) {
    const i = r * w + c;
    let v = d[i];
    if (c < w - 1) v = Math.min(v, d[i + 1] + 2);
    if (r < h - 1) { v = Math.min(v, d[i + w] + 2); if (c < w - 1) v = Math.min(v, d[i + w + 1] + 3); if (c > 0) v = Math.min(v, d[i + w - 1] + 3); }
    d[i] = v;
  }
  return d; // units: half cells (2 per cell)
}

// Sutherland–Hodgman: clip a ring (open, [x, y]) to an axis-aligned rectangle
function clipRect(ring, x0, y0, x1, y1) {
  let pts = ring;
  const edges = [[(p) => p[0] >= x0, (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= y0, (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0]],
    [(p) => p[1] <= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]]];
  for (const [inside, cut] of edges) {
    if (!pts.length) break;
    const outPts = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i + pts.length - 1) % pts.length], b = pts[i];
      if (inside(b)) { if (!inside(a)) outPts.push(cut(a, b)); outPts.push(b); } else if (inside(a)) outPts.push(cut(a, b));
    }
    pts = outPts;
  }
  return pts;
}
// Douglas–Peucker on an open ring (closing edge implied); points where keep(p) is true always stay
function simplifyOpen(ring, tol, keepFn) {
  if (ring.length < 4) return ring;
  const closed = ring.concat([ring[0]]);
  const keep = new Uint8Array(closed.length);
  closed.forEach((p, i) => { if (keepFn(p)) keep[i] = 1; });
  return simplify(closed, tol, keep).slice(0, -1);
}
// Douglas–Peucker on a closed ring of [x, y]
function simplify(ring, tol, keep = new Uint8Array(ring.length)) {
  if (ring.length < 5) return ring;
  // a closed ring starts and ends at the same point: also anchor the point farthest from it
  let far = 0, fd = -1;
  for (let i = 1; i < ring.length - 1; i++) {
    const d = (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2;
    if (d > fd) { fd = d; far = i; }
  }
  keep[0] = keep[far] = keep[ring.length - 1] = 1;
  // simplify between consecutive kept points (pre-kept ones too)
  const anchors = [];
  keep.forEach((k, i) => { if (k) anchors.push(i); });
  const stack = anchors.slice(1).map((b, i) => [anchors[i], b]);
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = ring[a], [bx, by] = ring[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((ring[i][0] - ax) * dy - (ring[i][1] - ay) * dx) / len;
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return ring.filter((_, i) => keep[i]);
}

// debug: GROUND_PNG=x,y,size writes data/raw/ground-debug.png (classes, blocks, kerbs) around a UTM point
async function debugPng(g, [x, y, size]) {
  const { PNG } = await import('pngjs');
  const fs = await import('node:fs');
  const n = Math.round(size / RES), c0 = Math.round(colOf(g, x - size / 2)), r0 = Math.round(rowOf(g, y + size / 2));
  const png = new PNG({ width: n, height: n });
  const col = [[255, 255, 255], [70, 72, 78], [215, 205, 190], [120, 170, 80], [90, 160, 110], [80, 160, 220]];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const i = (r0 + r) * g.w + c0 + c, o = (r * n + c) * 4;
    let rgb = col[g.cls[i]] || col[0];
    if (g.flags[i] & BUILDING) rgb = [240, 170, 120];
    else if (g.flags[i] & PRIVATE) rgb = [255, 240, 200];
    if (g.flags[i] & SEED) rgb = [30, 30, 220];
    if (g.flags[i] & BARRIER) rgb = [220, 30, 30];
    png.data.set([...rgb, 255], o);
  }
  fs.writeFileSync('data/raw/ground-debug.png', PNG.sync.write(png));
}

/**
 * @param frame scene frame (UTM)
 * @param src { municipality, blocks, parcels, buildings, barriers, axes, ruralAxes, pools, osmAreas } in UTM:
 *   polygons as arrays of rings of [x, y], lines as arrays of [x, y]
 * @param veg (x, y) -> true where there is low vegetation (LiDAR + NDVI)
 */
export function buildGround(frame, src, veg, log) {
  const g = makeGrid(frame);
  const { w, h, flags, cls } = g;
  log(`  ground grid ${w} x ${h} at ${RES} m`);
  // outside the municipality
  flags.fill(OUT);
  for (const rings of src.municipality) fillPolygon(g, rings, (i) => { flags[i] &= ~OUT; });
  for (const rings of src.blocks) fillPolygon(g, rings, (i) => { flags[i] |= PRIVATE | BLOCK; });
  for (const rings of src.parcels) fillPolygon(g, rings, (i) => { flags[i] |= PRIVATE; });
  for (const rings of src.buildings) fillPolygon(g, rings, (i) => { flags[i] |= PRIVATE | BUILDING | BLOCK; });
  for (const line of src.barriers) drawLine(g, line, (i) => { flags[i] |= BARRIER; });
  for (const line of src.axes) drawLine(g, line, (i) => { flags[i] |= SEED; });

  // Road vs pavement: a simultaneous flood through public, non-barrier cells, from the road axes (road) and from
  // the cells next to blocks (pavement). Each cell takes whichever arrives first, so a gap in a kerb line
  // (driveways, crossings) only lets a little through instead of flooding the whole pavement.
  const q = new Int32Array(1 << 24);
  let qh = 0, qt = 0;
  const open = (i) => !cls[i] && !(flags[i] & (PRIVATE | BARRIER | OUT));
  const push = (i, k) => { cls[i] = k; q[qt] = i; qt = (qt + 1) & (q.length - 1); };
  for (let i = 0; i < w * h; i++) if ((flags[i] & SEED) && open(i)) push(i, ROAD);
  for (let i = w; i < w * h - w; i++) {
    if (!open(i)) continue;
    const c = i % w;
    if ((c > 0 && (flags[i - 1] & PRIVATE)) || (c < w - 1 && (flags[i + 1] & PRIVATE)) || (flags[i - w] & PRIVATE) || (flags[i + w] & PRIVATE)) push(i, PAVE);
  }
  while (qh !== qt) {
    const i = q[qh]; qh = (qh + 1) & (q.length - 1);
    const c = i % w, k = cls[i];
    if (c > 0 && open(i - 1)) push(i - 1, k);
    if (c < w - 1 && open(i + 1)) push(i + 1, k);
    if (i >= w && open(i - w)) push(i - w, k);
    if (i < w * h - w && open(i + w)) push(i + w, k);
  }
  // rural roads that run inside parcels: a band around the axis
  for (const { line, half } of src.ruralAxes) drawLine(g, line, (i) => {
    if (!(flags[i] & (BUILDING | OUT)) && (flags[i] & PRIVATE)) cls[i] = ROAD;
  }, Math.round(half / RES));
  // the rest of the public space (kerb lines themselves, kerbed islands, plazas) is pavement near the town;
  // far from blocks (fields, river banks) pavement reached by the flood is dropped again
  // "in town": near urban blocks or buildings (rural parcels are private too, but they are fields)
  const near = distanceTo(g, (i) => (flags[i] & BLOCK) !== 0 && !(flags[i] & OUT), 255);
  for (let i = 0; i < w * h; i++) {
    if (flags[i] & (PRIVATE | OUT)) continue;
    if (near[i] > 60) { if (cls[i] === PAVE) cls[i] = 0; continue; } // 60 half-cells = 15 m
    if (!cls[i]) cls[i] = PAVE;
  }
  // green: low vegetation and parks (never on buildings or roads)
  for (let r = 0; r < h; r += 1) for (let c = 0; c < w; c++) {
    const i = r * w + c;
    if (cls[i] === ROAD || (flags[i] & (BUILDING | OUT)) || near[i] > 60) continue; // fields: the map texture
    if (veg(g.minE + (c + 0.5) * RES, g.maxN - (r + 0.5) * RES)) cls[i] = GREEN;
  }
  // vegetation from a 1 m NDVI is speckled: keep green only where most of the 5x5 neighbourhood is green,
  // and turn mostly-green spots into green (separable box sum)
  {
    const hs = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) {
      let s = 0;
      for (let c = -2; c < w; c++) {
        if (c + 2 < w && cls[r * w + c + 2] === GREEN) s++;
        if (c - 3 >= 0 && cls[r * w + c - 3] === GREEN) s--;
        if (c >= 0) hs[r * w + c] = s;
      }
    }
    const fixed = new Uint8Array(w * h);
    for (let c = 0; c < w; c++) {
      let s = 0;
      for (let r = -2; r < h; r++) {
        if (r + 2 < h) s += hs[(r + 2) * w + c];
        if (r - 3 >= 0) s -= hs[(r - 3) * w + c];
        if (r >= 0) fixed[r * w + c] = s;
      }
    }
    for (let i = 0; i < w * h; i++) {
      if (cls[i] === GREEN && fixed[i] < 13) cls[i] = (flags[i] & (PRIVATE | OUT)) || near[i] > 60 ? 0 : PAVE;
      else if (cls[i] !== GREEN && fixed[i] >= 17 && cls[i] !== ROAD && !(flags[i] & (BUILDING | OUT))) cls[i] = GREEN;
    }
  }
  for (const a of src.osmAreas) {
    const k = a.k === 'pitch' ? PITCH : a.k === 'water' ? WATER : GREEN;
    fillPolygon(g, a.rings, (i) => { if (cls[i] !== ROAD && !(flags[i] & (BUILDING | OUT))) cls[i] = k; });
  }
  for (const ring of src.pools) fillPolygon(g, [ring], (i) => { if (!(flags[i] & OUT)) cls[i] = WATER; });

  if (process.env.GROUND_PNG) debugPng(g, process.env.GROUND_PNG.split(',').map(Number));
  const stats = {};
  for (let i = 0; i < w * h; i++) if (cls[i]) stats[CLASS_NAMES[cls[i] - 1]] = (stats[CLASS_NAMES[cls[i] - 1]] || 0) + 1;
  log('  ground cells (ha):', Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, +(v * RES * RES / 1e4).toFixed(1)])));

  // Trace each layer per 40 m tile and triangulate; coordinates in dm relative to the scene origin.
  // The contour runs on the 3x3 mean of the layer mask (smooth lines instead of 0.5 m steps, no specks or
  // pinholes). Each tile looks one cell into its neighbours and is then clipped exactly to its square, so the
  // lines on both sides of a tile edge are the same and meet without seams.
  const n = Math.round(TILE / RES), N = n + 2;
  const out = CLASSES.map(() => ({ pos: [], idx: [] }));
  const contour = contours().size([N, N]).thresholds([0.5]);
  const vals = new Float64Array(N * N);
  const win = new Uint8Array((N + 2) * (N + 2));
  const at = (r, c) => (r < 0 || c < 0 || r >= h || c >= w ? 0 : cls[r * w + c]);
  const onEdge = (p) => Math.abs(p[0] - 1) < 1e-6 || Math.abs(p[0] - (n + 1)) < 1e-6 || Math.abs(p[1] - 1) < 1e-6 || Math.abs(p[1] - (n + 1)) < 1e-6;
  // Kerbs follow the outline of the carriageway wherever pavement, green or a pitch lies on the other side
  // (so they always sit exactly on the edge of the asphalt). Segments along a tile border are not edges.
  const kerbs = [];
  const sameBorder = (a, b) => [0, 1].some((k) => [1, n + 1].some((v) => Math.abs(a[k] - v) < 1e-6 && Math.abs(b[k] - v) < 1e-6));
  const classAtM = (x, y) => { const c = Math.floor(colOf(g, x)), r = Math.floor(rowOf(g, y)); return c < 0 || r < 0 || c >= w || r >= h ? 0 : cls[r * w + c]; };
  const isKerb = (a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 1e-6) return false;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, nx = -dy / len * 0.8, ny = dx / len * 0.8;
    const c1 = classAtM(mx + nx, my + ny), c2 = classAtM(mx - nx, my - ny);
    const side = (c) => c === PAVE || c === GREEN || c === PITCH;
    return (c1 === ROAD && side(c2)) || (c2 === ROAD && side(c1));
  };
  function kerbRuns(ptsM, ptsG, outRuns) {
    const m = ptsM.length;
    const keep = ptsM.map((p, i) => !sameBorder(ptsG[i], ptsG[(i + 1) % m]) && isKerb(p, ptsM[(i + 1) % m]));
    if (!keep.some(Boolean)) return;
    // start after a gap so runs that wrap around the ring stay in one piece
    let start = keep.findIndex((k) => !k);
    if (start < 0) { outRuns.push([...ptsM, ptsM[0]]); return; }
    let run = null;
    for (let k = 1; k <= m; k++) {
      const i = (start + k) % m;
      if (keep[i]) { run ||= [ptsM[i]]; run.push(ptsM[(i + 1) % m]); } else if (run) { outRuns.push(run); run = null; }
    }
    if (run) outRuns.push(run);
  }
  for (let tr = 0; tr * n < h; tr++) for (let tc = 0; tc * n < w; tc++) {
    // window of classes: tile plus two cells around (one for the overlap, one for the blur)
    const r0 = tr * n - 2, c0 = tc * n - 2;
    let anyCls = false;
    for (let y = 0; y < N + 2; y++) for (let x = 0; x < N + 2; x++) { const v = at(r0 + y, c0 + x); win[y * (N + 2) + x] = v; if (v) anyCls = true; }
    if (!anyCls) continue;
    CLASSES.forEach((name, li) => {
      const test = LAYER_TEST[li];
      let any = false;
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        let sum = 0;
        for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) if (test(win[(y + dy) * (N + 2) + x + dx])) sum++;
        vals[y * N + x] = sum / 9;
        if (sum >= 5 && x >= 1 && y >= 1 && x <= n && y <= n) any = true;
      }
      if (!any) return;
      const [mp] = contour(vals);
      const o = out[li];
      for (const poly of mp.coordinates) {
        const rings = [];
        for (const ring of poly) {
          let r = clipRect(ring.slice(0, -1), 1, 1, n + 1, n + 1);
          if (r.length < 3) continue;
          r = simplifyOpen(r, 0.12 / RES, onEdge);
          if (r.length >= 3) rings.push(r);
        }
        if (!rings.length) continue;
        const toM = ([gx, gy]) => [frame.minE + (c0 + 1 + gx) * RES, frame.maxN - (r0 + 1 + gy) * RES];
        if (name === 'road') for (const r of rings) kerbRuns(r.map(toM), r, kerbs);
        const flat = [], holes = [];
        for (const r of rings) {
          if (flat.length) holes.push(flat.length / 2);
          for (const p of r) flat.push(...toM(p));
        }
        const tri = earcut(flat, holes);
        const base = o.pos.length / 2;
        for (let i = 0; i < flat.length; i += 2) o.pos.push(Math.round((flat[i] - frame.E0) * 10), Math.round((flat[i + 1] - frame.N0) * 10));
        for (const t of tri) o.idx.push(base + t);
      }
    });
  }
  // class of the cell under a point (0 = none), for colouring the edge of the plinth
  const classAt = (x, y) => {
    const c = Math.floor(colOf(g, x)), r = Math.floor(rowOf(g, y));
    return c < 0 || r < 0 || c >= w || r >= h ? 0 : cls[r * w + c];
  };
  log(`  ${kerbs.length} kerb runs along the carriageway`);
  return { meshes: out, classAt, kerbs };
}
