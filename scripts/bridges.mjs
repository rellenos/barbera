// Bridges: the OSM ways tagged bridge=yes (roads, railways, foot and cycle bridges) become 3D decks in the
// viewer. The deck follows the LiDAR surface model along the way (the DSM sees the deck; the terrain model has
// it removed), smoothed. Where a bridge is, the street ribbons and the ballast bed of the ground are not drawn,
// so a road passing over another one no longer paints its asphalt across it.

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
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

/**
 * @param ways OSM ways { tags, line: [[x, y]] } (UTM)
 * @param dsmAt (x, y) -> surface height (LiDAR, 1 m) or NaN
 * @param demAt (x, y) -> terrain height
 * @returns [{ k: 'road' | 'rail' | 'foot', half, lanes, oneway, pts: [[x, y, z]] }] with z the top of the deck
 */
export function buildBridges(ways, dsmAt, demAt, log) {
  const out = [];
  for (const { tags: t, line } of ways) {
    if (!t.bridge || t.bridge === 'no' || line.length < 2) continue;
    const k = t.railway === 'rail' ? 'rail' : ROAD.test(t.highway || '') ? 'road' : FOOT.test(t.highway || '') ? 'foot' : null;
    if (!k) continue;
    const cum = cumul(line), len = cum.at(-1);
    if (len < 6) continue;
    const oneway = t.oneway === 'yes' || t.oneway === '-1' || /^motorway/.test(t.highway || '') || t.junction === 'roundabout';
    let lanes = parseInt(t.lanes, 10);
    if (!(lanes > 0)) lanes = oneway ? (/^(motorway|trunk)$/.test(t.highway) ? 2 : 1) : 2;
    const half = k === 'rail' ? 2.2 : k === 'foot' ? 1.6 : (lanes * 3.3) / 2 + 1.0;
    // samples every 2 m: the DSM across the deck (median of five points), the terrain at the two ends
    const n = Math.max(2, Math.ceil(len / 2)), raw = [];
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const q = along(line, cum, (len * i) / n);
      const nx = -q.ty, ny = q.tx, w = Math.min(half * 0.6, 2);
      raw.push(median([-1, -0.5, 0, 0.5, 1].map((f) => dsmAt(q.p[0] + nx * w * f, q.p[1] + ny * w * f))));
      pts.push(q.p);
    }
    const zA = demAt(...line[0]), zB = demAt(...line.at(-1));
    // a running median over 9 samples removes vehicles and lamp posts, then a short mean smooths the steps
    const med = raw.map((_, i) => median(raw.slice(Math.max(0, i - 4), i + 5)));
    const z = med.map((v, i) => {
      const lin = zA + ((zB - zA) * i) / n;
      return Number.isFinite(v) && Math.abs(v - lin) < 25 ? v : lin;
    });
    const zs = z.map((_, i) => { const s = z.slice(Math.max(0, i - 2), i + 3); return s.reduce((a, b) => a + b, 0) / s.length; });
    // the ends sit on the ground (the road goes on at grade from there)
    zs[0] = Math.max(zs[0], zA); zs[n] = Math.max(zs[n], zB);
    out.push({ k, half, lanes, oneway, pts: pts.map((p, i) => [p[0], p[1], zs[i]]) });
  }
  // footways mapped along a road bridge (its pavements) are part of that deck
  const kept = out.filter((b) => {
    if (b.k !== 'foot') return true;
    const m = b.pts[b.pts.length >> 1], q = b.pts[Math.min(b.pts.length - 1, (b.pts.length >> 1) + 1)], p0 = b.pts[Math.max(0, (b.pts.length >> 1) - 1)];
    const L = Math.hypot(q[0] - p0[0], q[1] - p0[1]) || 1;
    return !bridgeAt(out, ['road', 'rail'], m, (q[0] - p0[0]) / L, (q[1] - p0[1]) / L, 2.5);
  });
  out.length = 0;
  out.push(...kept);
  const c = { road: 0, rail: 0, foot: 0 };
  for (const b of out) c[b.k]++;
  log(`  ${out.length} bridges (${c.road} road, ${c.rail} rail, ${c.foot} foot)`);
  return out;
}

// the bridge (of the given kinds) that a point of a line running in direction (ux, uy) is on, with the deck
// height there; null if none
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
      if (d <= b.half + extra && d < bd) { bd = d; best = { b, z: a[2] + (c[2] - a[2]) * t, end: (i === 1 && t === 0) || (i === P.length - 1 && t === 1) }; }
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
