// Bridges: the OSM ways tagged bridge=yes (roads, railways, foot and cycle bridges) become 3D decks in the
// viewer. Ways that continue one another (OSM splits long viaducts) are joined first. A deck runs straight from
// the ground at one end to the ground at the other (the abutments sit on the embankments, which the terrain
// model has): the viewer takes the two end heights from its own terrain, so the deck meets the ground exactly
// and never follows the noise of a surface model (catenaries, vehicles, lamp posts). Parallel decks (the two
// carriageways of a motorway) are narrowed so they do not overlap. Where a bridge is, the street ribbons and the
// ballast bed of the ground are not drawn, so a road passing over another one no longer paints across it.

const ROAD = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/;
const FOOT = /^(footway|cycleway|path|pedestrian|track|bridleway|steps)$/;

function cumul(line) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
  return cum;
}
function along(line, cum, s) {
  let i = 1;
  while (i < line.length - 1 && cum[i] < s) i++;
  const a = line[i - 1], b = line[i], L = cum[i] - cum[i - 1] || 1e-9, t = Math.max(0, Math.min(1, (s - cum[i - 1]) / L));
  return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], tx: (b[0] - a[0]) / L, ty: (b[1] - a[1]) / L };
}
const kindOf = (t) => (t.railway === 'rail' ? 'rail' : ROAD.test(t.highway || '') ? 'road' : FOOT.test(t.highway || '') ? 'foot' : null);

// join bridge ways of the same kind that meet end to end (and only two of them meet there)
function chain(ways) {
  const key = (p) => Math.round(p[0] * 2) + ',' + Math.round(p[1] * 2);
  let items = ways.map((w) => ({ ...w, line: w.line.slice() }));
  for (let pass = 0; pass < 30; pass++) {
    const ends = new Map();
    items.forEach((w, i) => { for (const [p, e] of [[w.line[0], 0], [w.line.at(-1), 1]]) (ends.get(key(p)) || ends.set(key(p), []).get(key(p))).push({ i, e }); });
    let merged = 0;
    const used = new Set();
    for (const l of ends.values()) {
      if (l.length !== 2) continue;
      const [a, b] = l;
      if (a.i === b.i || used.has(a.i) || used.has(b.i) || items[a.i].k !== items[b.i].k) continue;
      const la = a.e === 1 ? items[a.i].line : items[a.i].line.slice().reverse();
      const lb = b.e === 0 ? items[b.i].line : items[b.i].line.slice().reverse();
      // only a smooth continuation (not a ramp leaving the main deck at a sharp angle)
      const u = [la.at(-1)[0] - la.at(-2)[0], la.at(-1)[1] - la.at(-2)[1]], v = [lb[1][0] - lb[0][0], lb[1][1] - lb[0][1]];
      if ((u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v) || 1) < 0.8) continue;
      items[a.i] = { ...items[a.i], line: la.concat(lb.slice(1)), lanes: Math.max(items[a.i].lanes, items[b.i].lanes) };
      items[b.i] = null;
      used.add(a.i); used.add(b.i);
      merged++;
    }
    items = items.filter(Boolean);
    if (!merged) break;
  }
  return items;
}

/**
 * @param ways OSM ways { tags, line: [[x, y]] } (UTM)
 * @param demAt (x, y) -> terrain height
 * @returns [{ k: 'road' | 'rail' | 'foot', half, lanes, oneway, pts: [[x, y, z, t]] }]: z the top of the deck
 *   (straight between the terrain at the two ends), t the fraction along the deck
 */
export function buildBridges(ways, demAt, log) {
  const raw = [];
  for (const { tags: t, line } of ways) {
    if (!t.bridge || t.bridge === 'no' || line.length < 2) continue;
    const k = kindOf(t);
    if (!k) continue;
    const oneway = t.oneway === 'yes' || t.oneway === '-1' || /^motorway/.test(t.highway || '') || t.junction === 'roundabout';
    let lanes = parseInt(t.lanes, 10);
    if (!(lanes > 0)) lanes = oneway ? (/^(motorway|trunk)$/.test(t.highway) ? 2 : 1) : 2;
    raw.push({ k, line, lanes, oneway });
  }
  const out = [];
  for (const c of chain(raw)) {
    const cum = cumul(c.line), len = cum.at(-1);
    if (len < 6) continue;
    const half = c.k === 'rail' ? 2.2 : c.k === 'foot' ? 1.6 : (c.lanes * 3.5) / 2 + 0.7;
    const zA = demAt(...c.line[0]), zB = demAt(...c.line.at(-1));
    const n = Math.max(2, Math.ceil(len / 2)), pts = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n, q = along(c.line, cum, len * t);
      pts.push([q.p[0], q.p[1], zA + (zB - zA) * t, t]);
    }
    out.push({ k: c.k, half, lanes: c.lanes, oneway: c.oneway, len, pts });
  }
  // footways mapped along a road bridge (its pavements) are part of that deck
  const kept = out.filter((b) => {
    if (b.k !== 'foot') return true;
    const i = b.pts.length >> 1, m = b.pts[i], q = b.pts[Math.min(b.pts.length - 1, i + 1)], p0 = b.pts[Math.max(0, i - 1)];
    const L = Math.hypot(q[0] - p0[0], q[1] - p0[1]) || 1;
    return !bridgeAt(out, ['road', 'rail'], m, (q[0] - p0[0]) / L, (q[1] - p0[1]) / L, 2.5);
  });
  // parallel decks side by side: each at most half the distance between their axes (with a 10 cm joint), but
  // never under three quarters of its width (where two ramps leave a deck they overlap a little instead)
  for (const b of kept) {
    const full = b.half;
    for (const f of [0.25, 0.5, 0.75]) {
      const i = Math.round((b.pts.length - 1) * f), p = b.pts[i], q = b.pts[Math.min(b.pts.length - 1, i + 1)], p0 = b.pts[Math.max(0, i - 1)];
      const L = Math.hypot(q[0] - p0[0], q[1] - p0[1]) || 1;
      for (const o of kept) {
        if (o === b) continue;
        if ((o.k === 'foot') !== (b.k === 'foot')) continue;
        if (!bridgeAt([o], [o.k], p, (q[0] - p0[0]) / L, (q[1] - p0[1]) / L, b.half)) continue; // parallel and close
        const d = distTo(o, p);
        if (d > 0.5 && d < b.half + o.half) b.half = Math.max(full * 0.75, Math.min(b.half, (d * b.half) / (b.half + o.half) - 0.05));
      }
    }
  }
  // joints: deck ends that meet another deck (an end within 3 m of another end, or on another deck). A free end
  // stands on the ground; at a joint the bridge goes on (ramps leaving a viaduct), so it is not brought down
  // there. Joints are numbered; ja / jb = the joint at each end, or -1 for a free end.
  const jid = [];
  let nj = 0;
  kept.forEach((b, i) => { b.ja = -1; b.jb = -1; });
  const ends = kept.flatMap((b, i) => [[i, 'ja', b.pts[0]], [i, 'jb', b.pts.at(-1)]]);
  for (const [i, f, p] of ends) {
    if (kept[i][f] >= 0) continue;
    for (const [k, g, q] of ends) {
      if (k === i || Math.hypot(p[0] - q[0], p[1] - q[1]) > 3) continue;
      const id = kept[k][g] >= 0 ? kept[k][g] : nj++;
      kept[k][g] = id;
      kept[i][f] = id;
    }
    if (kept[i][f] >= 0) continue;
    // an end on the side of another deck
    for (const o of kept) {
      if (o === kept[i] || distTo(o, p) > o.half + 1) continue;
      o.joints = o.joints || [];
      const id = nj++;
      o.joints.push(id);
      kept[i][f] = id;
      break;
    }
  }
  const c = { road: 0, rail: 0, foot: 0 };
  for (const b of kept) c[b.k]++;
  log(`  ${kept.length} bridges (${c.road} road, ${c.rail} rail, ${c.foot} foot) from ${raw.length} OSM ways`);
  return kept;
}
function distTo(b, p) {
  let bd = Infinity;
  for (let i = 1; i < b.pts.length; i++) {
    const a = b.pts[i - 1], c = b.pts[i], vx = c[0] - a[0], vy = c[1] - a[1], L2 = vx * vx + vy * vy || 1e-9;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2));
    bd = Math.min(bd, Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t));
  }
  return bd;
}

// the bridge (of the given kinds) that a point of a line running in direction (ux, uy) is on, with the deck
// height and the fraction t along the deck there; null if none
export function bridgeAt(bridges, kinds, p, ux, uy, extra = 1.5) {
  let best = null, bd = Infinity;
  for (const b of bridges) {
    if (!kinds.includes(b.k)) continue;
    const P = b.pts;
    for (let i = 1; i < P.length; i++) {
      const a = P[i - 1], c = P[i], vx = c[0] - a[0], vy = c[1] - a[1], L2 = vx * vx + vy * vy || 1e-9, L = Math.sqrt(L2);
      if (Math.abs((vx * ux + vy * uy) / L) < 0.7) continue;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2));
      const d = Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t);
      if (d <= b.half + extra && d < bd) { bd = d; best = { b, z: a[2] + (c[2] - a[2]) * t, t: a[3] + (c[3] - a[3]) * t, end: (i === 1 && t === 0) || (i === P.length - 1 && t === 1) }; }
    }
  }
  return best;
}

// split lines into the pieces that are not on a bridge (lines near a bridge are resampled every 2 m)
export function cutAtBridges(lines, bridges, kinds) {
  const boxes = bridges.filter((b) => kinds.includes(b.k)).map((b) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of b.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    return [x0 - 15, y0 - 15, x1 + 15, y1 + 15];
  });
  const out = [];
  for (const line of lines) {
    const near = line.some(([x, y]) => boxes.some((bx) => x >= bx[0] && x <= bx[2] && y >= bx[1] && y <= bx[3]))
      || boxes.some((bx) => { // a long segment may cross a box without a vertex in it
        for (let i = 1; i < line.length; i++) {
          const a = line[i - 1], b = line[i];
          if (Math.max(a[0], b[0]) >= bx[0] && Math.min(a[0], b[0]) <= bx[2] && Math.max(a[1], b[1]) >= bx[1] && Math.min(a[1], b[1]) <= bx[3]) return true;
        }
        return false;
      });
    if (!near) { out.push(line); continue; }
    const cum = cumul(line), len = cum.at(-1), n = Math.max(1, Math.ceil(len / 2));
    let cur = [];
    for (let i = 0; i <= n; i++) {
      const q = along(line, cum, (len * i) / n);
      const on = bridgeAt(bridges, kinds, q.p, q.tx, q.ty);
      if (on && !on.end) { if (cur.length > 1) out.push(cur); cur = []; } else cur.push(q.p);
    }
    if (cur.length > 1) out.push(cur);
  }
  return out;
}
