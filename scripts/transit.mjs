// Public transport lines from Xarxa (https://xarxa.deiyx.cat, the transit map of Catalonia built from the ATM
// GTFS and others), as 3D tubes floating over the streets.
//   - lines: those with a stop in Barberà, and the railways that cross it (not the coaches that only pass by on
//     the motorway); cut at the edge of the model
//   - every line is snapped to the street (OSM car ways) or track (MTM track axes) it runs along, so the lines
//     sharing a street share one axis; there they are laid side by side across the street, in a fixed order
//     (rail, then by network and number), 1.1 m apart; the offsets are smoothed along each line, so a tube slides
//     over to its place at a junction instead of jumping; which side is which is chained along the lines, so the
//     order of the tubes survives the turns (no twisting); a line that comes from two feeds is drawn once
// Output: [{ id, n (short name), l (long name), c (colour), m (mode), p: [[x, y, x, y, ...] per piece] }] in UTM.

const STEP = 2, SNAP = 14, SPACING = 1.1, SMOOTH_AXIS = 3, SMOOTH_OFFSET = 12;

function resample(line) {
  const out = [];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(L / STEP));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}
// Douglas–Peucker on an open polyline
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len;
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/**
 * @param lines Xarxa lines.geojson features (WGS84)
 * @param index Xarxa index.json ({ routes, stops })
 * @param targets { road: [{ id, line }], rail: [{ id, line }] } in UTM
 */
export function buildTransit(lines, index, targets, toUtm, inMuni, log) {
  // routes with a stop in the municipality
  const served = new Set();
  for (const s of index.stops) if (inMuni(...toUtm(s.x, s.y))) for (const r of s.r || []) served.add(r);
  // snapping: segments of the streets and tracks in 20 m buckets
  const B = 20, buckets = { road: new Map(), rail: new Map() };
  for (const kind of ['road', 'rail']) for (const t of targets[kind]) for (let i = 1; i < t.line.length; i++) {
    const a = t.line[i - 1], b = t.line[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 0.01) continue;
    const seg = { id: t.id, a, b, ux: (b[0] - a[0]) / L, uy: (b[1] - a[1]) / L, L };
    const n = Math.ceil(L / B) + 1;
    for (let k = 0; k <= n; k++) {
      const x = a[0] + ((b[0] - a[0]) * k) / n, y = a[1] + ((b[1] - a[1]) * k) / n;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1], [-1, 0], [0, -1], [-1, -1], [1, -1], [-1, 1]]) {
        const key = Math.floor(x / B) + dx + ',' + (Math.floor(y / B) + dy);
        (buckets[kind].get(key) || buckets[kind].set(key, new Set()).get(key)).add(seg);
      }
    }
  }
  const snap = (kind, p, ux, uy, prev) => {
    let best = null, bd = SNAP, keep = null, kd = SNAP + 3;
    for (const s of buckets[kind].get(Math.floor(p[0] / B) + ',' + Math.floor(p[1] / B)) || []) {
      if (Math.abs(s.ux * ux + s.uy * uy) < 0.6) continue;
      const t = Math.max(0, Math.min(s.L, (p[0] - s.a[0]) * s.ux + (p[1] - s.a[1]) * s.uy));
      const q = [s.a[0] + s.ux * t, s.a[1] + s.uy * t], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
      const hit = { id: s.id, q, nxr: -s.uy, nyr: s.ux };
      if (d < bd) { bd = d; best = hit; }
      if (prev && s.id === prev && d < kd) { kd = d; keep = hit; }
    }
    // stay on the same street unless another one is clearly closer
    return keep && (!best || kd < bd + 3) ? keep : best;
  };

  // the lines and their pieces inside the model, resampled and snapped
  const items = [];
  lines.forEach((f) => {
    const p = f.properties, r = index.routes[p.i];
    if (!r || p.m === 'plan') return;
    const rail = p.m === 'rail' || r.m === 'rail' || /^(rodalies|renfe|fgc|metro|ferroext)$/.test(r.g || '');
    if (!served.has(p.i) && !rail) return;
    const parts = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const pieces = [];
    for (const part of parts) {
      const pts = resample(part.map(([lon, lat]) => toUtm(lon, lat)));
      let cur = [];
      for (const q of pts) { if (inMuni(q[0], q[1])) cur.push(q); else { if (cur.length > 5) pieces.push(cur); cur = []; } }
      if (cur.length > 5) pieces.push(cur);
    }
    if (!pieces.length) return;
    const kind = rail ? 'rail' : 'road';
    const snapped = pieces.map((pts) => {
      let prev = null;
      return pts.map((q, i) => {
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const dx = (b[0] - a[0]) / L, dy = (b[1] - a[1]) / L;
        const sn = snap(kind, q, dx, dy, prev);
        prev = sn ? sn.id : null;
        return { raw: q, s: sn, dx, dy };
      });
    });
    items.push({ f, r, rail, snapped });
  });
  // the same line from two feeds (e.g. GEN_ and SAB_ of the same bus): keep the one with more of it here
  {
    const best = new Map();
    for (const it of items) {
      const k = it.rail + '|' + it.r.s, n = it.snapped.reduce((a, pc) => a + pc.length, 0);
      if (!best.has(k) || best.get(k).n < n) best.set(k, { it, n });
    }
    const keep = new Set([...best.values()].map((v) => v.it));
    for (let i = items.length - 1; i >= 0; i--) if (!keep.has(items[i])) items.splice(i, 1);
  }
  // The sense of each street (which side is "left" for the slots) is chained along the lines themselves: where a
  // line goes from one street to the next, the two are given senses that keep the line's side, so the order of
  // the tubes survives the turn instead of flipping and twisting them. Constraints counted over all the lines,
  // the strongest first (union-find with parity); a conflict loses.
  {
    const edges = new Map();
    for (const it of items) for (const pc of it.snapped) for (let i = 1; i < pc.length; i++) {
      const A = pc[i - 1], Bq = pc[i];
      if (!A.s || !Bq.s || A.s.id === Bq.s.id) continue;
      const sa = Math.sign(-A.dy * A.s.nxr + A.dx * A.s.nyr) || 1, sb = Math.sign(-Bq.dy * Bq.s.nxr + Bq.dx * Bq.s.nyr) || 1;
      const key = A.s.id < Bq.s.id ? A.s.id + '|' + Bq.s.id : Bq.s.id + '|' + A.s.id;
      const e = edges.get(key) || edges.set(key, { a: A.s.id, b: Bq.s.id, plus: 0, minus: 0 }).get(key);
      // keep the side: sign[b] = sign[a] * sa * sb
      const rel = sa * sb; // symmetric: the same whichever way round
      if (rel > 0) e.plus++; else e.minus++;
    }
    const parent = new Map(), par = new Map();
    const find = (x) => {
      if (!parent.has(x)) { parent.set(x, x); par.set(x, 1); }
      if (parent.get(x) === x) return x;
      const r = find(parent.get(x));
      par.set(x, par.get(x) * par.get(parent.get(x)));
      parent.set(x, r);
      return r;
    };
    const list = [...edges.values()].sort((x, y) => Math.max(y.plus, y.minus) - Math.max(x.plus, x.minus));
    for (const e of list) {
      const rel = e.plus >= e.minus ? 1 : -1;
      const ra = find(e.a), rb = find(e.b);
      if (ra === rb) continue;
      parent.set(rb, ra);
      par.set(rb, par.get(e.a) * par.get(e.b) * rel);
    }
    for (const it of items) for (const pc of it.snapped) for (const p of pc) if (p.s) {
      find(p.s.id);
      const sg = par.get(p.s.id);
      p.s.nx = p.s.nxr * sg; p.s.ny = p.s.nyr * sg;
    }
  }
  // a fixed order for the slots: rail first, then network, then the line number
  const num = (s) => { const m = /\d+/.exec(s || ''); return m ? +m[0] : 9999; };
  items.sort((a, b) => (b.rail - a.rail) || String(a.r.g).localeCompare(String(b.r.g)) || num(a.r.s) - num(b.r.s) || String(a.r.s).localeCompare(String(b.r.s)));
  items.forEach((it, k) => { it.rank = k; });
  // which lines use each street (at least 6 samples, so a corner clipped at a junction does not count)
  const use = new Map();
  for (const it of items) {
    const count = new Map();
    for (const pc of it.snapped) for (const s of pc) if (s.s) count.set(s.s.id, (count.get(s.s.id) || 0) + 1);
    for (const [id, c] of count) if (c >= 6) (use.get(id) || use.set(id, []).get(id)).push(it.rank);
  }
  for (const l of use.values()) l.sort((a, b) => a - b);
  const out = [];
  let shared = 0;
  for (const it of items) {
    const pieces = it.snapped.map((pc) => {
      // position on the street axis plus the line's slot across it; smoothed along the line
      const axis = [], offs = [];
      for (const { raw, s } of pc) {
        if (!s) { axis.push(raw); offs.push([0, 0]); continue; }
        const l = use.get(s.id);
        const k = l ? l.indexOf(it.rank) : -1;
        axis.push(s.q);
        if (k < 0) { offs.push([0, 0]); continue; }
        if (l.length > 1) shared++;
        const off = (k - (l.length - 1) / 2) * SPACING;
        offs.push([s.nx * off, s.ny * off]);
      }
      const avg = (arr, w) => arr.map((_, i) => {
        let x = 0, y = 0, n = 0;
        for (let j = Math.max(0, i - w); j <= Math.min(arr.length - 1, i + w); j++) { x += arr[j][0]; y += arr[j][1]; n++; }
        return [x / n, y / n];
      });
      // the street axis a little (snapping steps), the slot offset a lot (a tube slides over to its place)
      const a = avg(axis, SMOOTH_AXIS), o = avg(offs, SMOOTH_OFFSET);
      return simplify(a.map((p, i) => [p[0] + o[i][0], p[1] + o[i][1]]), 0.08);
    });
    out.push({ id: it.r.id, n: it.r.s, l: it.r.l, c: '#' + String(it.r.c || '888888').replace('#', ''), m: it.rail ? 'rail' : 'bus', g: it.r.g, p: pieces });
  }
  log(`  ${out.length} lines (${out.filter((o) => o.m === 'rail').length} rail), ${served.size} routes with a stop here; ${use.size} streets carry a line, ${[...use.values()].filter((l) => l.length > 1).length} more than one`);
  void shared;
  return out;
}
