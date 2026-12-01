// Streets "from the catalogue": carriageways and pavements of standard widths along the road axes of the AMB
// 1:1000 map, instead of the measured shapes. Simple and regular, like a city model:
//   - axes (MTM E_EIX_*) are joined where a street simply continues; junctions are where a street ends on another one or two axes cross
//   - each street gets a width from its OSM type and lanes (3-3.5 m per lane) and, in town, pavements of 1.5-3 m;
//     only narrowed when it would not fit between the facades (distance to blocks and buildings)
//   - the carriageway and the pavements are ribbons of constant width; ribbons of different streets are joined
//     with a smooth union, which rounds the corners of the junctions
//   - markings: zebra crossings at the mouths of town junctions with a stop line before them, centre lines and
//     lane lines, edge lines on country roads
// Output: a road field (Uint8, 0.5 contour = edge of the asphalt, 1 m ramp), the surface raster updated in place
// (pavements, and old road cells that are no longer road), crossing quads and paint segments (UTM).
import { SURFACE } from './ground.mjs';

const STD = { // [lane width, pavement width in town]
  motorway: [3.6, 0], trunk: [3.5, 0], primary: [3.4, 3], secondary: [3.3, 3], tertiary: [3.2, 2.5],
  unclassified: [3.0, 2], residential: [3.0, 2], living_street: [2.6, 1.5], service: [3.0, 1.2], default: [3.0, 2],
};
const K_ROAD = 3, K_PAVE = 1.5; // m, smooth union (corner rounding)
const DASH = 3, GAP = 4.5, CROSS_W = 3.5;

const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };
const key = (p) => Math.round(p[0] * 2) + ',' + Math.round(p[1] * 2);

// join axes that simply continue (a node with exactly two ends of the same kind)
function mergeAxes(axes) {
  let lines = axes.map((a) => ({ ...a, line: a.line.slice() }));
  for (let pass = 0; pass < 20; pass++) {
    const ends = new Map();
    lines.forEach((l, i) => {
      for (const [p, end] of [[l.line[0], 0], [l.line.at(-1), 1]]) (ends.get(key(p)) || ends.set(key(p), []).get(key(p))).push({ i, end });
    });
    let merged = 0;
    const used = new Set();
    for (const list of ends.values()) {
      if (list.length !== 2) continue;
      const [a, b] = list;
      if (a.i === b.i || used.has(a.i) || used.has(b.i) || lines[a.i].kind !== lines[b.i].kind) continue;
      const la = a.end === 1 ? lines[a.i].line : lines[a.i].line.slice().reverse(); // ends at the node
      const lb = b.end === 0 ? lines[b.i].line : lines[b.i].line.slice().reverse(); // starts at the node
      lines[a.i] = { ...lines[a.i], line: la.concat(lb.slice(1)) };
      lines[b.i] = null;
      used.add(a.i); used.add(b.i);
      merged++;
    }
    lines = lines.filter(Boolean);
    if (!merged) break;
  }
  return lines;
}

// Roundabouts: the OSM ways tagged junction=roundabout, joined into rings, with a circle fitted to them
// (algebraic least squares). Only rings that really are round (residual under 12 % of the radius) are kept.
export function findRoundabouts(ways) {
  const rb = ways.filter((w) => w.tags.junction === 'roundabout' || w.tags.junction === 'circular');
  const k = (p) => Math.round(p[0] * 2) + ',' + Math.round(p[1] * 2);
  const parent = rb.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const ends = new Map();
  rb.forEach((w, i) => { for (const p of [w.line[0], w.line.at(-1)]) { const kk = k(p); if (ends.has(kk)) parent[find(i)] = find(ends.get(kk)); else ends.set(kk, i); } });
  const groups = new Map();
  rb.forEach((w, i) => (groups.get(find(i)) || groups.set(find(i), []).get(find(i))).push(w));
  const out = [];
  for (const ws of groups.values()) {
    const pts = ws.flatMap((w) => w.line);
    if (pts.length < 6) continue;
    // fit x^2 + y^2 + D x + E y + F = 0 around the mean (normal equations, 3x3, Cramer)
    const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    let Sxx = 0, Sxy = 0, Syy = 0, Sx = 0, Sy = 0, Sz = 0, Szx = 0, Szy = 0;
    for (const [px, py] of pts) {
      const x = px - mx, y = py - my, z = x * x + y * y;
      Sxx += x * x; Sxy += x * y; Syy += y * y; Sx += x; Sy += y; Sz += z; Szx += z * x; Szy += z * y;
    }
    const n = pts.length;
    const M = [[Sxx, Sxy, Sx], [Sxy, Syy, Sy], [Sx, Sy, n]], v = [-Szx, -Szy, -Sz];
    const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const d0 = det(M);
    if (Math.abs(d0) < 1e-9) continue;
    const col = (j) => M.map((row, i) => row.map((x, jj) => (jj === j ? v[i] : x)));
    const D = det(col(0)) / d0, E = det(col(1)) / d0, Fc = det(col(2)) / d0;
    const cx = -D / 2, cy = -E / 2, r = Math.sqrt(Math.max(0, cx * cx + cy * cy - Fc));
    const rms = Math.sqrt(pts.reduce((a, [px, py]) => a + (Math.hypot(px - mx - cx, py - my - cy) - r) ** 2, 0) / n);
    // the ring must go most of the way round
    const angles = pts.map(([px, py]) => Math.atan2(py - my - cy, px - mx - cx)).sort((a, b) => a - b);
    let gap = angles[0] + 2 * Math.PI - angles.at(-1);
    for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i] - angles[i - 1]);
    if (r < 6 || r > 60 || rms > 0.12 * r || gap > Math.PI / 2) continue;
    out.push({ c: [cx + mx, cy + my], r, tags: ws[0].tags });
  }
  return out;
}

// position and direction at arclength s along a polyline with cumulative lengths cum
function along(line, cum, s) {
  let i = 1;
  while (i < line.length - 1 && cum[i] < s) i++;
  const a = line[i - 1], b = line[i], L = cum[i] - cum[i - 1] || 1e-9, t = Math.max(0, Math.min(1, (s - cum[i - 1]) / L));
  const tx = (b[0] - a[0]) / L, ty = (b[1] - a[1]) / L;
  return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], tx, ty, nx: -ty, ny: tx };
}

export function buildStreets(grid, surface, nearBlock, axesIn, osmWays, log, extra = {}) {
  const roundabouts = extra.roundabouts || [], footWays = extra.footWays || [];
  const { w, h, res, minE, maxN } = grid;
  const cellOf = (x, y) => { const c = Math.floor((x - minE) / res), r = Math.floor((maxN - y) / res); return c < 0 || r < 0 || c >= w || r >= h ? -1 : r * w + c; };
  const nearM = (x, y) => { const i = cellOf(x, y); return i < 0 ? 0 : nearBlock[i] * res / 2; }; // metres to blocks/buildings

  // ---- OSM tags by proximity ----
  const CELL = 50, index = new Map();
  for (const way of [...osmWays, ...footWays.map((f) => ({ ...f, foot: true }))]) for (let i = 1; i < way.line.length; i++) {
    const a = way.line[i - 1], b = way.line[i], seg = { a, b, t: way.tags, foot: !!way.foot };
    for (const p of [a, b, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]]) {
      const k = Math.floor(p[0] / CELL) + ',' + Math.floor(p[1] / CELL);
      (index.get(k) || index.set(k, new Set()).get(k)).add(seg);
    }
  }
  const tagsNear = (p, ux, uy, foot = false, maxD = 10) => {
    let best = null, bd = maxD;
    const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const s of index.get(cx + dx + ',' + (cy + dy)) || []) {
      const vx = s.b[0] - s.a[0], vy = s.b[1] - s.a[1], L = Math.hypot(vx, vy) || 1;
      if (s.foot !== foot || Math.abs((vx * ux + vy * uy) / L) < 0.85) continue;
      const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * vx + (p[1] - s.a[1]) * vy) / (L * L)));
      const d = Math.hypot(p[0] - s.a[0] - vx * t, p[1] - s.a[1] - vy * t);
      if (d < bd) { bd = d; best = s.t; }
    }
    return best;
  };

  // ---- streets with their widths ----
  // roundabouts: the MTM arcs go, the streets that reach the ring are trimmed to it and a true circle is added
  const onRing = (p) => roundabouts.some((q) => Math.hypot(p[0] - q.c[0], p[1] - q.c[1]) < q.r + 4);
  const axes = [];
  for (const a of axesIn) {
    const flags = a.line.map(onRing);
    if (flags.filter(Boolean).length >= a.line.length * 0.6) continue; // an arc of the ring (or inside it)
    let line = a.line.slice(), f = flags.slice();
    // trim the end runs that lie on or inside a ring, and end the street exactly on the circle
    for (const end of [0, 1]) {
      if (end) { line.reverse(); f.reverse(); }
      if (f[0]) {
        const q = roundabouts.find((q) => Math.hypot(line[0][0] - q.c[0], line[0][1] - q.c[1]) < q.r + 4);
        let i = 0;
        while (i < line.length - 1 && f[i]) i++;
        line = line.slice(i); f = f.slice(i);
        const p = line[0], d = Math.hypot(p[0] - q.c[0], p[1] - q.c[1]) || 1;
        line.unshift([q.c[0] + ((p[0] - q.c[0]) * q.r) / d, q.c[1] + ((p[1] - q.c[1]) * q.r) / d]);
        f.unshift(false);
      }
      if (end) { line.reverse(); f.reverse(); }
    }
    if (line.length >= 2) axes.push({ ...a, line });
  }
  const lines = mergeAxes(axes).filter((l) => l.line.length >= 2);
  for (const q of roundabouts) {
    const n = Math.max(24, Math.round(q.r * 3)), line = [];
    for (let i = 0; i <= n; i++) { const t = (i / n) * 2 * Math.PI; line.push([q.c[0] + q.r * Math.cos(t), q.c[1] + q.r * Math.sin(t)]); }
    lines.push({ line, kind: 'urban', ring: q });
  }
  const streets = [];
  for (const l of lines) {
    const cum = [0];
    for (let i = 1; i < l.line.length; i++) cum.push(cum[i - 1] + Math.hypot(l.line[i][0] - l.line[i - 1][0], l.line[i][1] - l.line[i - 1][1]));
    const len = cum.at(-1);
    if (len < 3) continue;
    const samples = [];
    for (let s = 0; s <= len; s += 4) samples.push(along(l.line, cum, s));
    const mid = samples[samples.length >> 1];
    let tags = l.ring ? l.ring.tags : tagsNear(mid.p, mid.tx, mid.ty);
    // a paved axis with no road in OSM but a footway or cycleway along it: a park path, drawn by paintPaths
    if (!tags && !l.ring && l.kind === 'urban' && tagsNear(mid.p, mid.tx, mid.ty, true, 6)) continue;
    tags = tags || {};
    const hw = (tags.highway || '').replace(/_link$/, '') || (l.kind === 'motorway' ? 'motorway' : l.kind === 'road' ? 'secondary' : 'residential');
    const std = STD[hw] || STD.default;
    const oneway = tags.oneway === 'yes' || tags.oneway === '-1' || tags.junction === 'roundabout' || hw === 'motorway';
    let lanes = parseInt(tags.lanes, 10);
    if (!(lanes > 0)) lanes = oneway ? (hw === 'motorway' || hw === 'trunk' ? 2 : 1) : 2;
    let half = Math.max(1.75, (lanes * std[0] + (hw === 'motorway' || hw === 'trunk' ? 2.5 : 0)) / 2);
    if (l.ring) { lanes = parseInt(tags.lanes, 10) > 0 ? parseInt(tags.lanes, 10) : l.ring.r >= 16 ? 2 : 1; half = lanes === 1 ? 2.9 : lanes * 1.75 + 0.3; }
    // in town: near blocks or buildings
    const nears = samples.map((q) => nearM(q.p[0], q.p[1])).sort((a, b) => a - b);
    const near = nears[nears.length >> 1];
    const town = near < 25;
    let side = town ? std[1] : 0;
    if (town) {
      const avail = near - 0.2; // keep clear of the facades
      if (half + side > avail) {
        half = Math.max(1.75, Math.min(half, avail - 1.0));
        side = Math.max(0.8, avail - half);
      }
    }
    streets.push({ line: l.line, cum, len, hw, lanes, oneway: oneway || !!l.ring, half, side, town, kind: l.kind, ring: l.ring });
  }

  // ---- junctions, from the geometry (the axes do not always share a node) ----
  // distance from p to a street's axis, and the station (arclength) of the closest point
  const project = (st, p) => {
    let bd = Infinity, bs = 0;
    for (let i = 1; i < st.line.length; i++) {
      const a = st.line[i - 1], b = st.line[i], vx = b[0] - a[0], vy = b[1] - a[1], L2 = vx * vx + vy * vy || 1e-9;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2));
      const d = Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t);
      if (d < bd) { bd = d; bs = st.cum[i - 1] + t * Math.sqrt(L2); }
    }
    return { d: bd, s: bs };
  };
  for (const st of streets) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of st.line) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    st.box = [x0 - 15, y0 - 15, x1 + 15, y1 + 15];
    st.ends = [{ clear: 0, junction: false }, { clear: 0, junction: false }];
    st.inner = []; // junctions along the street: { s, clear, cross } (cross: another street goes through)
  }
  const inBox = (b, p) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
  const reachOf = (o) => o.half + 3;
  streets.forEach((st, si) => {
    if (st.ring) return; // a ring has no ends
    [0, 1].forEach((end) => {
      const p = end ? st.line.at(-1) : st.line[0];
      const touch = [];
      streets.forEach((o, oi) => {
        if (oi === si || !inBox(o.box, p)) return;
        const q = project(o, p);
        if (q.d <= reachOf(o)) touch.push({ o, s: q.s, atEnd: !o.ring && (q.s < 2 || q.s > o.len - 2) });
      });
      // a single street touching end to end is the same street going on (or a bend), not a junction
      if (!touch.length || (touch.length === 1 && touch[0].atEnd)) return;
      st.ends[end] = { junction: true, clear: Math.max(...touch.map((t) => t.o.half + t.o.side)) + 1.0 };
      for (const t of touch) if (!t.atEnd) t.o.inner.push({ s: t.s, clear: st.half + st.side + 1.0, cross: false });
    });
  });
  // axes that cross each other without a node
  const segX = (a, b, c, d) => {
    const r = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]], den = r[0] * q[1] - r[1] * q[0];
    if (Math.abs(den) < 1e-9) return null;
    const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [t, u] : null;
  };
  for (let i = 0; i < streets.length; i++) for (let j = i + 1; j < streets.length; j++) {
    const A = streets[i], B = streets[j];
    if (A.box[0] > B.box[2] || B.box[0] > A.box[2] || A.box[1] > B.box[3] || B.box[1] > A.box[3]) continue;
    if ((A.kind === 'motorway') !== (B.kind === 'motorway')) continue; // bridges over the motorway
    for (let a = 1; a < A.line.length; a++) for (let b = 1; b < B.line.length; b++) {
      const x = segX(A.line[a - 1], A.line[a], B.line[b - 1], B.line[b]);
      if (!x) continue;
      const sa = A.cum[a - 1] + x[0] * (A.cum[a] - A.cum[a - 1]), sb = B.cum[b - 1] + x[1] * (B.cum[b] - B.cum[b - 1]);
      if (sa < 3 || sa > A.len - 3 || sb < 3 || sb > B.len - 3) continue; // at an end: seen above
      A.inner.push({ s: sa, clear: B.half + B.side + 1.0, cross: true });
      B.inner.push({ s: sb, clear: A.half + A.side + 1.0, cross: true });
    }
  }

  // ---- signed distance fields (cm), smooth union between streets ----
  const NONE = 32767;
  const sdR = new Int16Array(w * h).fill(NONE), sdP = new Int16Array(w * h).fill(NONE);
  const tmp = new Float32Array(w * h).fill(Infinity);
  const touched = [];
  for (const st of streets) {
    const reachM = st.half + st.side + 4;
    touched.length = 0;
    for (let i = 1; i < st.line.length; i++) {
      const a = st.line[i - 1], b = st.line[i];
      const vx = b[0] - a[0], vy = b[1] - a[1], L2 = vx * vx + vy * vy || 1e-9;
      const c0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - reachM - minE) / res)), c1 = Math.min(w - 1, Math.ceil((Math.max(a[0], b[0]) + reachM - minE) / res));
      const r0 = Math.max(0, Math.floor((maxN - Math.max(a[1], b[1]) - reachM) / res)), r1 = Math.min(h - 1, Math.ceil((maxN - Math.min(a[1], b[1]) + reachM) / res));
      for (let r = r0; r <= r1; r++) {
        const y = maxN - (r + 0.5) * res;
        for (let c = c0; c <= c1; c++) {
          const x = minE + (c + 0.5) * res;
          const t = Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / L2));
          const d = Math.hypot(x - a[0] - vx * t, y - a[1] - vy * t);
          if (d > reachM) continue;
          const idx = r * w + c;
          if (tmp[idx] === Infinity) touched.push(idx);
          if (d < tmp[idx]) tmp[idx] = d;
        }
      }
    }
    for (const idx of touched) {
      const d = tmp[idx];
      tmp[idx] = Infinity;
      const vr = d - st.half, vp = d - st.half - st.side;
      const or = sdR[idx] === NONE ? 1e3 : sdR[idx] / 100, op = sdP[idx] === NONE ? 1e3 : sdP[idx] / 100;
      sdR[idx] = Math.round(Math.max(-300, Math.min(300, smin(or, vr, K_ROAD))) * 100);
      sdP[idx] = Math.round(Math.max(-300, Math.min(300, smin(op, vp, K_PAVE))) * 100);
    }
  }

  // ---- road field and surface ----
  const road = new Uint8Array(w * h);
  let nRoad = 0;
  for (let i = 0; i < w * h; i++) {
    if (!surface[i]) continue; // outside the municipality
    const r = sdR[i] === NONE ? 1e3 : sdR[i] / 100, p = sdP[i] === NONE ? 1e3 : sdP[i] / 100;
    road[i] = Math.round(Math.max(0, Math.min(1, 0.5 - r / 1.0)) * 255);
    const isRoad = r <= 0, town = nearBlock[i] * res / 2 < 25;
    if (isRoad) { surface[i] = SURFACE.road; nRoad++; continue; }
    if (surface[i] === SURFACE.road) surface[i] = town ? SURFACE.pavement : SURFACE.ground; // the measured road that is not a street any more
    if (p <= 0 && town && surface[i] !== SURFACE.yard && surface[i] !== SURFACE.water && surface[i] !== SURFACE.pitch) surface[i] = SURFACE.pavement;
  }

  // the island in the middle of a roundabout is a lawn
  for (const st of streets) {
    if (!st.ring) continue;
    const { c, r } = st.ring, ri = r - st.half - 0.4;
    if (ri < 2) continue;
    const c0 = Math.max(0, Math.floor((c[0] - ri - minE) / res)), c1 = Math.min(w - 1, Math.ceil((c[0] + ri - minE) / res));
    const r0 = Math.max(0, Math.floor((maxN - c[1] - ri) / res)), r1 = Math.min(h - 1, Math.ceil((maxN - c[1] + ri) / res));
    for (let rr = r0; rr <= r1; rr++) for (let cc = c0; cc <= c1; cc++) {
      const i = rr * w + cc;
      if (!surface[i] || road[i] >= 128 || surface[i] === SURFACE.water) continue;
      if (Math.hypot(minE + (cc + 0.5) * res - c[0], maxN - (rr + 0.5) * res - c[1]) < ri) surface[i] = SURFACE.green;
    }
  }

  // ---- markings ----
  const crossings = [], paint = [];
  const seg = (a, b) => paint.push([a, b]);
  for (let si = 0; si < streets.length; si++) {
    const st = streets[si];
    const canCross = st.town && st.kind === 'urban' && st.side > 0 && !st.ring;
    const edgeIn = st.half - 0.15; // crossing bars stop just inside the kerbs
    const L = (q, o) => [q.p[0] + q.nx * o, q.p[1] + q.ny * o];
    const gaps = []; // stretches without lines: [from, to]
    // a crossing between stations sa and sa + CROSS_W, with a stop line on the side away from the junction
    // (dir = +1: the junction is ahead along the line; -1: behind)
    const crossing = (sa, dir) => {
      const A = along(st.line, st.cum, sa), Bq = along(st.line, st.cum, sa + CROSS_W);
      crossings.push([L(A, edgeIn), L(A, -edgeIn), L(Bq, -edgeIn), L(Bq, edgeIn)]);
      // stop line across the lanes that drive towards the junction (traffic on the right)
      const sStop = dir > 0 ? sa - 0.6 : sa + CROSS_W + 0.6;
      const from = st.oneway ? -st.half + 0.2 : 0, to = st.half - 0.2, rightOff = -dir;
      for (const dd of [-0.15, 0, 0.15]) {
        const qq = along(st.line, st.cum, sStop + dd);
        if (st.oneway) seg(L(qq, from), L(qq, to));
        else seg(qq.p, L(qq, to * rightOff));
      }
    };
    const room = CROSS_W + 1.2;
    if (!st.ring) [0, 1].forEach((end) => {
      const e = st.ends[end];
      const cross = e.junction && canCross && st.len > e.clear + CROSS_W + 6;
      const g = e.clear + (cross ? room : 1.5);
      if (end) { gaps.push([st.len - g, st.len]); if (cross) crossing(st.len - e.clear - CROSS_W, 1); }
      else { gaps.push([0, g]); if (cross) crossing(e.clear, -1); }
    });
    let lastX = -Infinity;
    for (const j of st.inner.sort((p, q) => p.s - q.s)) {
      if (!j.cross || j.s - lastX < 3) continue; // a side street on one side: the lines go on past its mouth
      lastX = j.s;
      const cross = canCross && j.s - j.clear - room > 2 && j.s + j.clear + room < st.len - 2;
      const g = j.clear + (cross ? room : 1.5);
      gaps.push([j.s - g, j.s + g]);
      if (cross) { crossing(j.s - j.clear - CROSS_W, 1); crossing(j.s + j.clear, -1); }
    }
    // the stretches with lines
    gaps.sort((a, b) => a[0] - b[0]);
    const spans = [];
    let cur = 0;
    for (const [a, b] of gaps) { if (a > cur) spans.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < st.len) spans.push([cur, st.len]);
    // lines along the street: [offset (m from the axis, + = left), dashed]
    const lns = [];
    const width = 2 * st.half;
    if (st.oneway) { for (let k = 1; k < st.lanes; k++) lns.push([-st.half + (k * width) / st.lanes, true]); }
    else if (width >= 5.5) {
      lns.push([0, st.lanes < 4]);
      const per = Math.floor(st.lanes / 2);
      for (let k = 1; k < per; k++) { lns.push([(k * width) / st.lanes, true]); lns.push([-(k * width) / st.lanes, true]); }
    }
    if (!st.town && st.half >= 2.5) { lns.push([st.half - 0.3, false]); lns.push([-st.half + 0.3, false]); }
    for (const [s0, s1] of spans) for (const [off, dashed] of lns) {
      if (s1 - s0 < 4) continue;
      const period = DASH + GAP;
      for (let s = s0; s < s1; s += dashed ? period : 1.0) {
        const e = Math.min(s1, s + (dashed ? DASH : 1.0));
        if (e - s < 0.3) continue;
        // follow curves: short pieces of 0.5 m
        for (let u = s; u < e; u += 0.5) {
          const qa = along(st.line, st.cum, u), qb = along(st.line, st.cum, Math.min(e, u + 0.5));
          seg([qa.p[0] + qa.nx * off, qa.p[1] + qa.ny * off], [qb.p[0] + qb.nx * off, qb.p[1] + qb.ny * off]);
        }
      }
    }
  }
  log(`  ${roundabouts.length} roundabouts; ${streets.length} streets (${streets.filter((s) => s.town).length} in town), ${(nRoad * res * res / 1e4).toFixed(1)} ha of carriageway, ${crossings.length} crossings, ${paint.length} paint pieces`);
  return { road, crossings, paint };
}
