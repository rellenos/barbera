// Ground surface of the municipality on a 0.5 m grid, rendered later into image tiles (scripts/tiles.mjs).
//
// Classification:
//   private   = AMB urban blocks (U_ILLA_URBANA) and Catastro parcels
//   public    = everything else inside the municipality
//   kerbs     = MTM kerb / pavement-edge / road-edge lines, drawn as barriers
//   road      = flood fill of public cells from the road axes (E_EIX_*) at the same time as pavement from the
//               blocks, never crossing a barrier; rural roads inside parcels: a band around the axis
//   pavement  = the rest of the public space in town
//   green     = low vegetation in town (LiDAR height < 1.5 m, NDVI > 0.2) and OSM parks/grass
//   pitch     = OSM sports pitches;  water = MTM pool rims (closed) and OSM water
// The surface raster combines these with yards (blocks and buildings) and, in the countryside, OSM land use,
// tracks, rail and rivers. One raster, one colour per cell: nothing can overlap or leave gaps.

export const RES = 0.5;
const CLASS_NAMES = ['road', 'pavement', 'green', 'pitch', 'water'];
const ROAD = 1, PAVE = 2, GREEN = 3, PITCH = 4, WATER = 5;
const PRIVATE = 1 << 0, BARRIER = 1 << 1, BUILDING = 1 << 2, SEED = 1 << 3, OUT = 1 << 4, BLOCK = 1 << 5;

// surface codes (0 = outside the municipality, transparent) and their colours
export const SURFACE = {
  road: 1, pavement: 2, green: 3, pitch: 4, water: 5, yard: 6,
  farm: 7, wood: 8, grass: 9, park: 10, cemetery: 11, railarea: 12, parking: 13, ground: 14,
  path: 15, rail: 16, river: 17, plaza: 18, platform: 19,
  paint: 20, kerb: 21, kerbShadow: 22, sand: 23, sleeper: 24,
};
// base colours of the materials; the viewer adds the texture (asphalt grain, paving joints, grass mottling...)
export const PALETTE = [
  '#000000', '#4f5257', '#cdc1af', '#7c9a4d', '#4f8f58', '#3f8db3', '#d4cab9',
  '#cbbd92', '#6b8a4a', '#a3b672', '#8cab5a', '#b6c0a2', '#b9ae9c', '#5a5d62', '#d2c5a9',
  '#c8b18c', '#6f6a63', '#5a9bbf', '#d8cebd', '#c4baa9',
  '#ecebe5', '#e8e3da', '#41444a', '#dcc9a0', '#8d877e',
];
const AREA_ORDER = ['farm', 'grass', 'wood', 'park', 'cemetery', 'railarea', 'parking', 'plaza', 'platform', 'water'];
const ROAD_HALF = { hw1: 10, hw2: 6.5, hw3: 4.25, hw4: 2.5, hwp: 3.5 };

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
// cells whose centre is within half of the polyline (exact distance, round ends); grid { w, h, minE, maxN, res }
export function bandLine(grid, line, half, set) {
  const { w, h, minE, maxN, res } = grid;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], vx = b[0] - a[0], vy = b[1] - a[1], L2 = vx * vx + vy * vy || 1e-9;
    const c0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - half - minE) / res)), c1 = Math.min(w - 1, Math.ceil((Math.max(a[0], b[0]) + half - minE) / res));
    const r0 = Math.max(0, Math.floor((maxN - Math.max(a[1], b[1]) - half) / res)), r1 = Math.min(h - 1, Math.ceil((maxN - Math.min(a[1], b[1]) + half) / res));
    for (let r = r0; r <= r1; r++) {
      const y = maxN - (r + 0.5) * res;
      for (let c = c0; c <= c1; c++) {
        const x = minE + (c + 0.5) * res;
        const t = Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / L2));
        if (Math.hypot(x - a[0] - vx * t, y - a[1] - vy * t) <= half) set(r * w + c);
      }
    }
  }
}
// The MTM draws many outlines (lawns, ponds) as several open lines: join them end to end into closed rings
export function chainRings(lines, tol = 0.05) {
  const key = (p) => Math.round(p[0] / tol) + ',' + Math.round(p[1] / tol);
  const open = [], rings = [];
  for (const l of lines) (isClosed(l) ? rings : open).push(l);
  const ends = new Map();
  const add = (i) => { for (const p of [open[i][0], open[i].at(-1)]) (ends.get(key(p)) || ends.set(key(p), []).get(key(p))).push(i); };
  open.forEach((_, i) => add(i));
  const used = new Uint8Array(open.length);
  for (let i = 0; i < open.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let ring = open[i].slice();
    for (let guard = 0; guard < 500 && !isClosed(ring); guard++) {
      const k = (ends.get(key(ring.at(-1))) || []).find((j) => !used[j]);
      if (k === undefined) break;
      used[k] = 1;
      const l = open[k];
      ring = ring.concat((key(l[0]) === key(ring.at(-1)) ? l : l.slice().reverse()).slice(1));
    }
    if (isClosed(ring)) rings.push(ring);
  }
  return rings;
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
  // town parks (OSM parks and gardens under 8 ha) are town all over: paved where there is no vegetation,
  // even far from the blocks and on a park parcel; big parks keep their meadows
  const inPark = new Uint8Array(w * h);
  for (const a of src.osmAreas) {
    if (a.k !== 'park') continue;
    let area = 0;
    for (const r of a.rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) area += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]) / 2;
    if (Math.abs(area) < 8e4) fillPolygon(g, a.rings, (i) => { if (!(flags[i] & (BLOCK | BUILDING | OUT))) inPark[i] = 1; });
  }
  const town = (i) => near[i] <= 60 || inPark[i] === 1;
  for (let i = 0; i < w * h; i++) {
    if ((flags[i] & OUT) || ((flags[i] & PRIVATE) && !inPark[i])) continue;
    if (!town(i)) { if (cls[i] === PAVE) cls[i] = 0; continue; } // 60 half-cells = 15 m
    if (!cls[i]) cls[i] = PAVE;
  }
  // green: low vegetation and parks (never on buildings or roads)
  for (let r = 0; r < h; r += 1) for (let c = 0; c < w; c++) {
    const i = r * w + c;
    if (cls[i] === ROAD || (flags[i] & (BUILDING | OUT)) || !town(i)) continue; // fields: the map texture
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
      if (cls[i] === GREEN && fixed[i] < 13) cls[i] = (flags[i] & OUT) || ((flags[i] & PRIVATE) && !inPark[i]) || !town(i) ? 0 : PAVE;
      else if (cls[i] !== GREEN && fixed[i] >= 17 && cls[i] !== ROAD && !(flags[i] & (BUILDING | OUT))) cls[i] = GREEN;
    }
  }
  // lawns and flower beds of the MTM; OSM grass. Parks as a whole are not green: their squares and paths are paved
  const free = (i) => cls[i] !== ROAD && !(flags[i] & (BUILDING | OUT)) && town(i);
  for (const ring of src.lawns || []) fillPolygon(g, [ring], (i) => { if (free(i)) cls[i] = GREEN; });
  for (const a of src.osmAreas) {
    if (!['pitch', 'water', 'grass', 'sand'].includes(a.k)) continue;
    const k = a.k === 'pitch' ? PITCH : a.k === 'water' ? WATER : a.k === 'sand' ? SURFACE.sand : GREEN;
    fillPolygon(g, a.rings, (i) => { if (cls[i] !== ROAD && !(flags[i] & (BUILDING | OUT))) cls[i] = k; });
  }
  for (const ring of src.dirt || []) fillPolygon(g, [ring], (i) => { if (free(i) && cls[i] !== WATER) cls[i] = SURFACE.path; });
  for (const ring of src.pools) fillPolygon(g, [ring], (i) => { if (!(flags[i] & OUT)) cls[i] = WATER; });
  for (const ring of src.ponds || []) fillPolygon(g, [ring], (i) => { if (!(flags[i] & (OUT | BUILDING))) cls[i] = WATER; });

  if (process.env.GROUND_PNG) debugPng(g, process.env.GROUND_PNG.split(',').map(Number));
  const stats = {};
  for (let i = 0; i < w * h; i++) if (cls[i]) { const n = CLASS_NAMES[cls[i] - 1] || Object.keys(SURFACE).find((k) => SURFACE[k] === cls[i]); stats[n] = (stats[n] || 0) + 1; }
  log('  ground cells (ha):', Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, +(v * RES * RES / 1e4).toFixed(1)])));

  // ---------- surface raster ----------
  const surface = new Uint8Array(w * h);
  // countryside: OSM land use, in priority order (later wins), then tracks, rail and rivers
  const rural = new Uint8Array(w * h);
  for (const kind of AREA_ORDER) {
    for (const a of src.osmAreas) if (a.k === kind) fillPolygon(g, a.rings, (i) => { rural[i] = SURFACE[kind]; });
  }
  const lineCode = { path: SURFACE.path, river: SURFACE.river };
  for (const l of src.osmLines) {
    const half = l.k === 'path' ? 0.75 : l.k === 'rail' ? 1.6 : l.k === 'river' ? 3.5 : ROAD_HALF[l.k];
    if (!half || l.t || l.k === 'rail' || l.k === 'path') continue; // rail and paths: see below and paintPaths
    const code = lineCode[l.k] || SURFACE.road;
    drawLine(g, l.line, (i) => { rural[i] = code; }, Math.max(0, Math.round(half / RES) - 1));
  }
  for (let i = 0; i < w * h; i++) {
    if (flags[i] & OUT) continue;
    if (cls[i]) surface[i] = cls[i];
    else if (flags[i] & (BUILDING | BLOCK)) surface[i] = SURFACE.yard;
    else surface[i] = rural[i] || SURFACE.ground;
  }
  // railway: a ballast bed of 3.2 m along each track axis of the MTM (tunnels are not drawn there), in town too
  const grid = { w, h, minE: g.minE, maxN: g.maxN, res: RES };
  for (const line of src.rail || []) bandLine(grid, line, 1.6, (i) => { if (!(flags[i] & (BUILDING | OUT))) surface[i] = SURFACE.rail; });
  // class of the cell under a point (0 = none / surface code), for colouring the edge of the plinth
  const index = (x, y) => { const c = Math.floor(colOf(g, x)), r = Math.floor(rowOf(g, y)); return c < 0 || r < 0 || c >= w || r >= h ? -1 : r * w + c; };
  const classAt = (x, y) => { const i = index(x, y); return i < 0 ? 0 : cls[i]; };
  const surfaceAt = (x, y) => { const i = index(x, y); return i < 0 ? 0 : surface[i]; };
  return { grid: { w, h, minE: g.minE, maxN: g.maxN, res: RES }, surface, classAt, surfaceAt, nearBlock: near };
}

// The carriageway as a smooth shape: the road mask of the surface raster has ~1 m notches and bumps (driveways,
// gaps in kerb lines, rasterised barriers). A morphological closing (1 cell) and opening (2 cells) removes them,
// then a Gaussian blur (sigma 1.6 cells = 0.8 m) makes a field whose 0.5 contour is the edge of the asphalt used
// by the ground tiles, the 3D kerbs and the road markings alike. Returns a Uint8Array (0..255) over the grid.
export function smoothRoad(grid, surface, log) {
  const { w, h } = grid;
  let a = new Uint8Array(w * h), b = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) a[i] = surface[i] === SURFACE.road ? 1 : 0;
  // separable square max/min filter (radius R) from src into dst, through tmp
  const filter = (src, dst, isMax, R) => {
    const tmp = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) {
      const o = r * w;
      for (let c = 0; c < w; c++) {
        let v = isMax ? 0 : 1;
        for (let d = -R; d <= R; d++) {
          const cc = c + d;
          const s = cc < 0 || cc >= w ? (isMax ? 0 : 1) : src[o + cc];
          v = isMax ? (s > v ? s : v) : (s < v ? s : v);
        }
        tmp[o + c] = v;
      }
    }
    for (let c = 0; c < w; c++) {
      for (let r = 0; r < h; r++) {
        let v = isMax ? 0 : 1;
        for (let d = -R; d <= R; d++) {
          const rr = r + d;
          const s = rr < 0 || rr >= h ? (isMax ? 0 : 1) : tmp[rr * w + c];
          v = isMax ? (s > v ? s : v) : (s < v ? s : v);
        }
        dst[r * w + c] = v;
      }
    }
  };
  // closing by one cell only (gaps up to ~0.5 m: narrow old-town pavements must survive), opening by two
  filter(a, b, true, 1); filter(b, a, false, 1); // closing: fill pinholes and small notches
  filter(a, b, false, 2); filter(b, a, true, 2); // opening: remove bumps and slivers up to ~1 m
  // Gaussian blur
  const SIG = 1.6, KR = 4;
  const k = []; let ks = 0;
  for (let d = -KR; d <= KR; d++) { const v = Math.exp(-(d * d) / (2 * SIG * SIG)); k.push(v); ks += v; }
  const kn = k.map((v) => v / ks);
  const hb = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const o = r * w;
    for (let c = 0; c < w; c++) {
      let s = 0;
      for (let d = -KR; d <= KR; d++) { const cc = Math.min(w - 1, Math.max(0, c + d)); s += a[o + cc] * kn[d + KR]; }
      hb[o + c] = s;
    }
  }
  const out = new Uint8Array(w * h);
  for (let c = 0; c < w; c++) {
    for (let r = 0; r < h; r++) {
      let s = 0;
      for (let d = -KR; d <= KR; d++) { const rr = Math.min(h - 1, Math.max(0, r + d)); s += hb[rr * w + c] * kn[d + KR]; }
      out[r * w + c] = Math.round(s * 255);
    }
  }
  let n = 0;
  for (let i = 0; i < w * h; i++) if (out[i] >= 128) n++;
  log(`  smoothed carriageway: ${(n * grid.res * grid.res / 1e4).toFixed(1)} ha`);
  return out;
}

// Paths, after the streets (scripts/streets.mjs): bands along OSM footways, paths and tracks and the MTM
// unpaved tracks. Unpaved ones are drawn as packed earth over grass, fields, bare ground and paving; paved ones
// only through green (a paved path across a lawn), the rest of the paving is already there.
const SOFT = new Set([SURFACE.green, SURFACE.park, SURFACE.grass, SURFACE.ground, SURFACE.farm, SURFACE.wood]);
export function paintPaths(grid, surface, paths, log) {
  let n = 0;
  for (const { line, half, unpaved } of paths) {
    bandLine(grid, line, half, (i) => {
      const v = surface[i];
      if (SOFT.has(v) || (unpaved && (v === SURFACE.pavement || v === SURFACE.plaza))) { surface[i] = unpaved ? SURFACE.path : SURFACE.plaza; n++; }
    });
  }
  log(`  ${paths.length} paths, ${(n * grid.res * grid.res / 1e4).toFixed(1)} ha`);
}
