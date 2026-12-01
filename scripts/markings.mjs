// Road markings that the 1:1000 map does not have, derived from the road axes (MTM E_EIX_*), the width of the
// carriageway measured on the surface raster, and OSM lanes / oneway where tagged:
//   two-way roads: a centre line (dashed; solid on roads with four lanes or more)
//   several lanes per direction: dashed lane lines
// The axis is re-centred on the measured carriageway. Lines stop a few metres before the ends of each axis
// (junctions) and wherever the width cannot be measured. Output: short segments [[x, y], [x, y]] in UTM.
import { SURFACE } from './ground.mjs';

const STEP = 2; // m between width samples along the axis
const DASH = 3, GAP = 4.5; // m
const END_TRIM = 7; // m kept clear at each end of an axis (junctions)

export function synthMarkings(grid, surface, axes, osmWays, log, road) {
  const { w, h, res, minE, maxN } = grid;
  const at = (x, y) => {
    const c = Math.floor((x - minE) / res), r = Math.floor((maxN - y) / res);
    return c < 0 || r < 0 || c >= w || r >= h ? 0 : road[r * w + c] >= 128 ? 1 : 0;
  };
  const isRoad = (v) => v === 1; // see 'at' below: 1 where the smoothed carriageway field is over 0.5
  // OSM road segments in a grid index, with their tags
  const CELL = 50, index = new Map();
  for (const way of osmWays) {
    for (let i = 1; i < way.line.length; i++) {
      const a = way.line[i - 1], b = way.line[i];
      const seg = { a, b, t: way.tags };
      for (const p of [a, b, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]]) {
        const key = Math.floor(p[0] / CELL) + ',' + Math.floor(p[1] / CELL);
        (index.get(key) || index.set(key, new Set()).get(key)).add(seg);
      }
    }
  }
  const tagsNear = (p, ux, uy) => {
    let best = null, bd = 8;
    const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const s of index.get(cx + dx + ',' + (cy + dy)) || []) {
        const vx = s.b[0] - s.a[0], vy = s.b[1] - s.a[1], L = Math.hypot(vx, vy) || 1;
        if (Math.abs((vx * ux + vy * uy) / L) < 0.9) continue; // not parallel
        const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * vx + (p[1] - s.a[1]) * vy) / (L * L)));
        const d = Math.hypot(p[0] - s.a[0] - vx * t, p[1] - s.a[1] - vy * t);
        if (d < bd) { bd = d; best = s.t; }
      }
    }
    return best;
  };
  // distance to the edge of the carriageway from p along direction (nx, ny)
  const reach = (p, nx, ny) => {
    for (let d = 0.25; d < 16; d += 0.25) if (!isRoad(at(p[0] + nx * d, p[1] + ny * d))) return d;
    return Infinity;
  };
  const segs = [];
  let lines = 0;
  for (const axis of axes) {
    // resample the axis every STEP metres
    const pts = [];
    let total = 0;
    for (let i = 1; i < axis.length; i++) total += Math.hypot(axis[i][0] - axis[i - 1][0], axis[i][1] - axis[i - 1][1]);
    if (total < 2 * END_TRIM + DASH) continue;
    let acc = 0, i = 1, segLen = Math.hypot(axis[1][0] - axis[0][0], axis[1][1] - axis[0][1]);
    for (let s = END_TRIM; s <= total - END_TRIM; s += STEP) {
      while (acc + segLen < s && i < axis.length - 1) { acc += segLen; i++; segLen = Math.hypot(axis[i][0] - axis[i - 1][0], axis[i][1] - axis[i - 1][1]); }
      const a = axis[i - 1], b = axis[i], t = segLen ? (s - acc) / segLen : 0;
      const ux = (b[0] - a[0]) / (segLen || 1), uy = (b[1] - a[1]) / (segLen || 1);
      pts.push({ s, p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], ux, uy });
    }
    // width and centre at each sample
    for (const q of pts) {
      const nx = -q.uy, ny = q.ux;
      if (!isRoad(at(q.p[0], q.p[1]))) { q.ok = false; continue; }
      const l = reach(q.p, nx, ny), r = reach(q.p, -nx, -ny);
      q.width = l + r;
      q.ok = Number.isFinite(q.width) && q.width >= 5 && q.width <= 24;
      q.c = [q.p[0] + nx * (l - r) / 2, q.p[1] + ny * (l - r) / 2];
      q.nx = nx; q.ny = ny;
    }
    let good = pts.filter((q) => q.ok);
    if (good.length < 3) continue;
    // one layout per axis, from the median width and the OSM tags in the middle
    const widths = good.map((q) => q.width).sort((x, y) => x - y), W = widths[widths.length >> 1];
    // samples much wider or narrower than usual are junctions, bays or bus stops: no lines there
    for (const q of pts) if (q.ok && Math.abs(q.width - W) > 1.2) q.ok = false;
    good = pts.filter((q) => q.ok);
    if (good.length < 3) continue;
    // smooth the centre line (moving average over about 10 m) so the lines run straight and parallel
    const cs = pts.map((q, k) => {
      if (!q.ok) return null;
      let sx = 0, sy = 0, n = 0;
      for (let j = Math.max(0, k - 2); j <= Math.min(pts.length - 1, k + 2); j++) if (pts[j].ok) { sx += pts[j].c[0]; sy += pts[j].c[1]; n++; }
      return [sx / n, sy / n];
    });
    pts.forEach((q, k) => { if (q.ok) { q.c = cs[k]; q.width = W; } });
    const mid = good[good.length >> 1];
    const tags = tagsNear(mid.p, mid.ux, mid.uy) || {};
    const oneway = tags.oneway === 'yes' || tags.oneway === '-1' || tags.junction === 'roundabout';
    let lanes = parseInt(tags.lanes, 10);
    if (!(lanes > 0)) lanes = oneway ? (W >= 6.5 ? 2 : 1) : (W >= 12.5 ? 4 : W >= 5.8 ? 2 : 1);
    lanes = Math.min(lanes, Math.max(1, Math.floor(W / 2.9))); // only as many lanes as fit
    // offsets of the lines across the road (fractions of the width, from the centre) and dashing
    const offsets = [];
    if (oneway) { for (let k = 1; k < lanes; k++) offsets.push({ f: -0.5 + k / lanes, dashed: true }); }
    else if (lanes >= 2) {
      offsets.push({ f: 0, dashed: lanes < 4 });
      const per = Math.floor(lanes / 2);
      for (let k = 1; k < per; k++) { offsets.push({ f: k / lanes, dashed: true }); offsets.push({ f: -k / lanes, dashed: true }); }
    }
    if (!offsets.length) continue;
    lines++;
    for (const o of offsets) {
      // walk the samples, emitting dashes (or solid pieces) only between consecutive good samples
      for (let k = 1; k < pts.length; k++) {
        const qa = pts[k - 1], qb = pts[k];
        if (!qa.ok || !qb.ok) continue;
        const pa = [qa.c[0] + qa.nx * o.f * qa.width, qa.c[1] + qa.ny * o.f * qa.width];
        const pb = [qb.c[0] + qb.nx * o.f * qb.width, qb.c[1] + qb.ny * o.f * qb.width];
        if (!o.dashed) { segs.push([pa, pb]); continue; }
        // dash pattern by distance along the axis
        const s0 = qa.s, s1 = qb.s, period = DASH + GAP;
        for (let d = Math.ceil(s0 / period) * period - period; d < s1; d += period) {
          const t0 = Math.max(0, (d - s0) / (s1 - s0)), t1 = Math.min(1, (d + DASH - s0) / (s1 - s0));
          if (t1 <= t0) continue;
          segs.push([[pa[0] + (pb[0] - pa[0]) * t0, pa[1] + (pb[1] - pa[1]) * t0], [pa[0] + (pb[0] - pa[0]) * t1, pa[1] + (pb[1] - pa[1]) * t1]]);
        }
      }
    }
  }
  log(`  synthetic markings on ${lines} axes, ${segs.length} segments`);
  return segs;
}
