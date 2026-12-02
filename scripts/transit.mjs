// Public transport lines from Xarxa (https://xarxa.deiyx.cat, the transit map of Catalonia built from the ATM
// GTFS and others), as 3D tubes floating over the streets.
//   - lines: those with a stop in Barberà, and the railways that cross it (not the coaches that only pass by on
//     the motorway); cut at the edge of the model
//   - every line is snapped to the street (OSM car ways) or track (MTM track axes) it runs along, so the lines
//     sharing a street share one axis; there they are laid side by side across the street, in a fixed order
//     (rail, then by network and number), 1.1 m apart; the offsets are smoothed along each line, so a tube slides
//     over to its place at a junction instead of jumping
// Output: [{ id, n (short name), l (long name), c (colour), m (mode), p: [[x, y, x, y, ...] per piece] }] in UTM.

const STEP = 2, SNAP = 14, SPACING = 1.1, SMOOTH = 5;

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
  // OSM ways run either way: give the ways that continue one another the same sense (through their shared
  // ends, where they go on in a nearly straight line), so the slots across a street keep their side
  const sign = new Map();
  for (const kind of ['road', 'rail']) {
    const T = targets[kind].filter((t) => t.line.length > 1), key = (p) => Math.round(p[0] * 10) + ',' + Math.round(p[1] * 10);
    const ends = new Map();
    const dir = (t, end) => { const l = t.line, a = end ? l.at(-2) : l[1], b = end ? l.at(-1) : l[0], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / L, (b[1] - a[1]) / L]; }; // pointing out of the way
    T.forEach((t) => { for (const end of [0, 1]) { const k = key(end ? t.line.at(-1) : t.line[0]); (ends.get(k) || ends.set(k, []).get(k)).push([t, end]); } });
    for (const t0 of T) {
      if (sign.has(t0.id)) continue;
      sign.set(t0.id, 1);
      const queue = [t0];
      while (queue.length) {
        const t = queue.pop();
        for (const end of [0, 1]) for (const [o, oe] of ends.get(key(end ? t.line.at(-1) : t.line[0])) || []) {
          if (o === t || sign.has(o.id)) continue;
          const d1 = dir(t, end), d2 = dir(o, oe), c = d1[0] * d2[0] + d1[1] * d2[1];
          if (c > -0.7) continue; // not a straight continuation
          // going on straight: the two ways agree when one ends where the other starts
          sign.set(o.id, end !== oe ? sign.get(t.id) : -sign.get(t.id));
          queue.push(o);
        }
      }
    }
  }
  // snapping: segments of the streets and tracks in 20 m buckets
  const B = 20, buckets = { road: new Map(), rail: new Map() };
  for (const kind of ['road', 'rail']) for (const t of targets[kind]) for (let i = 1; i < t.line.length; i++) {
    const a = t.line[i - 1], b = t.line[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 0.01) continue;
    const seg = { id: t.id, a, b, ux: (b[0] - a[0]) / L, uy: (b[1] - a[1]) / L, L, sg: sign.get(t.id) || 1 };
    const n = Math.ceil(L / B) + 1;
    for (let k = 0; k <= n; k++) {
      const x = a[0] + ((b[0] - a[0]) * k) / n, y = a[1] + ((b[1] - a[1]) * k) / n;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1], [-1, 0], [0, -1], [-1, -1], [1, -1], [-1, 1]]) {
        const key = Math.floor(x / B) + dx + ',' + (Math.floor(y / B) + dy);
        (buckets[kind].get(key) || buckets[kind].set(key, new Set()).get(key)).add(seg);
      }
    }
  }
  const snap = (kind, p, ux, uy) => {
    let best = null, bd = SNAP;
    for (const s of buckets[kind].get(Math.floor(p[0] / B) + ',' + Math.floor(p[1] / B)) || []) {
      if (Math.abs(s.ux * ux + s.uy * uy) < 0.6) continue;
      const t = Math.max(0, Math.min(s.L, (p[0] - s.a[0]) * s.ux + (p[1] - s.a[1]) * s.uy));
      const q = [s.a[0] + s.ux * t, s.a[1] + s.uy * t], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
      if (d < bd) { bd = d; best = { id: s.id, q, nx: -s.uy * s.sg, ny: s.ux * s.sg }; }
    }
    return best;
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
    const snapped = pieces.map((pts) => pts.map((q, i) => {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return { raw: q, s: snap(kind, q, (b[0] - a[0]) / L, (b[1] - a[1]) / L) };
    }));
    items.push({ f, r, rail, snapped });
  });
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
      const pos = pc.map(({ raw, s }) => {
        if (!s) return raw;
        const l = use.get(s.id);
        const k = l ? l.indexOf(it.rank) : -1;
        if (k < 0) return s.q;
        if (l.length > 1) shared++;
        const off = (k - (l.length - 1) / 2) * SPACING;
        return [s.q[0] + s.nx * off, s.q[1] + s.ny * off];
      });
      const sm = pos.map((_, i) => {
        let x = 0, y = 0, n = 0;
        for (let j = Math.max(0, i - SMOOTH); j <= Math.min(pos.length - 1, i + SMOOTH); j++) { x += pos[j][0]; y += pos[j][1]; n++; }
        return [x / n, y / n];
      });
      return simplify(sm, 0.08);
    });
    out.push({ id: it.r.id, n: it.r.s, l: it.r.l, c: '#' + String(it.r.c || '888888').replace('#', ''), m: it.rail ? 'rail' : 'bus', g: it.r.g, p: pieces });
  }
  log(`  ${out.length} lines (${out.filter((o) => o.m === 'rail').length} rail), ${served.size} routes with a stop here; ${use.size} streets carry a line, ${[...use.values()].filter((l) => l.length > 1).length} more than one`);
  void shared;
  return out;
}
