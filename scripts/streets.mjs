// Streets "from the catalogue" along the OpenStreetMap road network: carriageways and pavements of standard
// widths, not the measured shapes. OSM has the network as a graph (ways meeting at shared nodes), roundabouts
// as rings, and the crossings, traffic lights and stop signs as tagged nodes, so junctions, zebra crossings and
// stop lines go exactly where they are:
//   - width of each way from its type, lanes or width tag (3-3.6 m per lane, a parking lane in town streets) and,
//     in town, pavements of 1.5-3 m; narrowed only when it would not fit between the facades
//   - round roundabouts become true circles (fitted to the ring), with a lawn island; the ways that reach them
//     end exactly on the circle
//   - the carriageway and the pavements are ribbons of constant width joined with a smooth union, which rounds
//     the corners of the junctions
//   - markings: zebra crossings at the OSM crossing nodes, stop lines before traffic lights and at stop / give
//     way signs, centre and lane lines (broken at crossroads), edge lines on country roads
// Output: a road field (Uint8, 0.5 contour = edge of the asphalt, 1 m ramp), the surface raster updated in place,
// crossing quads and paint segments (UTM), traffic light poles [x, y, heading] and the street lines.
import { SURFACE } from './ground.mjs';

const STD = { // [lane width, pavement width in town]
  motorway: [3.6, 0], trunk: [3.5, 0], primary: [3.4, 3], secondary: [3.3, 3], tertiary: [3.2, 2.5],
  unclassified: [3.0, 2], residential: [3.0, 2], living_street: [2.8, 1.5], service: [3.0, 1.2], default: [3.0, 2],
};
const PARKING = new Set(['tertiary', 'unclassified', 'residential', 'living_street']); // a lane of parked cars in town
const K_ROAD = 3, K_PAVE = 1.5; // m, smooth union (corner rounding)
const DASH = 3, GAP = 4.5, CROSS_W = 4;

const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };

// Roundabouts: the OSM ways tagged junction=roundabout, joined into rings, with a circle fitted to them
// (algebraic least squares). Only rings that are round enough (residual under 18 % of the radius) are kept.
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
    const angles = pts.map(([px, py]) => Math.atan2(py - my - cy, px - mx - cx)).sort((a, b) => a - b);
    let gap = angles[0] + 2 * Math.PI - angles.at(-1);
    for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i] - angles[i - 1]);
    if (r < 5 || r > 60 || rms > 0.18 * r || gap > (2 * Math.PI) / 3) continue;
    out.push({ c: [cx + mx, cy + my], r, tags: ws[0].tags, ways: ws });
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
const cumul = (line) => { const c = [0]; for (let i = 1; i < line.length; i++) c.push(c[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1])); return c; };

/**
 * @param ways OSM car ways { id, tags, nodes: [node ids], line: [[x, y]] } (UTM), bridges and tunnels left out
 * @param furniture Map node id -> tags (crossings, traffic signals, stop and give way signs)
 */
export function buildStreets(grid, surface, nearBlock, ways, furniture, log) {
  const { w, h, res, minE, maxN } = grid;
  const cellOf = (x, y) => { const c = Math.floor((x - minE) / res), r = Math.floor((maxN - y) / res); return c < 0 || r < 0 || c >= w || r >= h ? -1 : r * w + c; };
  const nearM = (x, y) => { const i = cellOf(x, y); return i < 0 ? 0 : nearBlock[i] * res / 2; }; // metres to blocks/buildings

  // ---- arms at each node (how many way ends and way passages meet there), from all the ways ----
  const arms = new Map();
  for (const wy of ways) wy.nodes.forEach((id, i) => arms.set(id, (arms.get(id) || 0) + (i > 0) + (i < wy.nodes.length - 1)));

  // ---- roundabouts: round rings become circles; the ways that reach them end on the circle ----
  const roundabouts = findRoundabouts(ways);
  const ringWays = new Set(), ringOf = new Map(); // node id -> roundabout
  for (const q of roundabouts) for (const wy of q.ways) { ringWays.add(wy); for (const id of wy.nodes) ringOf.set(id, q); }
  const lines = [];
  for (const wy of ways) {
    if (ringWays.has(wy) || wy.line.length < 2) continue;
    let line = wy.line.map((p) => p.slice());
    // other roundabouts and loops (oval ones): rounded off (Chaikin, the end nodes stay where they are)
    if (wy.tags.junction === 'roundabout' || wy.tags.junction === 'circular') for (let pass = 0; pass < 3 && line.length > 2; pass++) {
      const o = [line[0]];
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], b = line[i];
        if (i > 1) o.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
        if (i < line.length - 1) o.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
      }
      o.push(line.at(-1));
      line = o;
    }
    for (const i of [0, line.length - 1]) {
      const q = ringOf.get(wy.nodes[i]);
      if (!q) continue;
      const p = line[i], d = Math.hypot(p[0] - q.c[0], p[1] - q.c[1]) || 1;
      line[i] = [q.c[0] + ((p[0] - q.c[0]) * q.r) / d, q.c[1] + ((p[1] - q.c[1]) * q.r) / d];
    }
    lines.push({ line, tags: wy.tags, nodes: wy.nodes, orig: wy.line });
  }
  for (const q of roundabouts) {
    const n = Math.max(24, Math.round(q.r * 3)), line = [];
    for (let i = 0; i <= n; i++) { const t = (i / n) * 2 * Math.PI; line.push([q.c[0] + q.r * Math.cos(t), q.c[1] + q.r * Math.sin(t)]); }
    lines.push({ line, tags: q.tags, nodes: [], ring: q });
  }

  // ---- streets with their widths ----
  const streets = [];
  for (const l of lines) {
    const cum = cumul(l.line), len = cum.at(-1);
    if (len < 1) continue;
    const t = l.tags;
    const hw = (t.highway || 'residential').replace(/_link$/, '');
    const std = STD[hw] || STD.default;
    const oneway = !!l.ring || t.oneway === 'yes' || t.oneway === '-1' || t.junction === 'roundabout' || hw === 'motorway' || /_link$/.test(t.highway || '');
    let lanes = parseInt(t.lanes, 10);
    if (!(lanes > 0)) lanes = l.ring ? (l.ring.r >= 16 ? 2 : 1) : oneway ? (hw === 'motorway' || hw === 'trunk' ? 2 : 1) : hw === 'service' ? 1 : 2;
    const samples = [];
    for (let s = 0; s <= len; s += 4) samples.push(along(l.line, cum, s));
    const nears = samples.map((q) => nearM(q.p[0], q.p[1])).sort((a, b) => a - b);
    const near = nears[nears.length >> 1];
    const town = near < 25;
    const tw = parseFloat(t.width);
    const parking = town && PARKING.has(hw) && !l.ring;
    let carriage = tw >= 3 && tw <= 30 ? tw : lanes * std[0] + (hw === 'motorway' || hw === 'trunk' ? 2.5 : 0) + (parking ? 2.2 : 0);
    if (l.ring) carriage = lanes === 1 ? 5.8 : lanes * 3.5 + 0.6;
    let half = Math.max(1.75, carriage / 2);
    let side = town && hw !== 'service' ? std[1] : 0;
    if (town && !l.ring) {
      const avail = near - 0.2; // keep clear of the facades
      if (half + side > avail) {
        half = Math.max(1.75, Math.min(half, avail - 1.0));
        side = Math.max(side ? 0.8 : 0, avail - half);
      }
    }
    // station of each OSM node along the (possibly smoothed) line
    const co = l.orig ? cumul(l.orig) : [], f = co.length ? len / (co.at(-1) || 1) : 1;
    const endRings = l.ring ? [] : [ringOf.get(l.nodes[0]), ringOf.get(l.nodes.at(-1))].filter(Boolean);
    streets.push({ endRings, nodeS: co.map((v) => v * f), line: l.line, cum, len, hw, lanes, oneway, reverse: t.oneway === '-1', half, side, town, parking, nodes: l.nodes, ring: l.ring, motorway: hw === 'motorway' || hw === 'trunk' });
  }
  // streets meeting at each node (a ring counts at all the nodes of its ways)
  const atNode = new Map();
  const addAt = (id, i) => (atNode.get(id) || atNode.set(id, []).get(id)).push(i);
  streets.forEach((st, i) => {
    st.nodes.forEach((id) => addAt(id, i));
    if (st.ring) for (const wy of st.ring.ways) for (const id of wy.nodes) addAt(id, i);
  });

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
          // a street that reaches a roundabout stops at its circle: nothing of it inside the ring
          if (st.endRings.length && st.endRings.some((q) => (x - q.c[0]) ** 2 + (y - q.c[1]) ** 2 < q.r * q.r)) continue;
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
  // the island in the middle of a roundabout is a lawn, all of it (not a lawn of the map with paving around)
  for (const st of streets) {
    if (!st.ring) continue;
    const { c, r } = st.ring, ri = r - st.half + 0.6; // up to under the edge of the asphalt (the road wins there)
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
  const crossings = [], paint = [], poles = [];
  const seg = (a, b) => paint.push([a, b]);
  let nZebra = 0, nStop = 0;
  const MARKED = (t) => !!t && (t.highway === 'crossing' || !!t.crossing) && !/^(unmarked|no|informal)$/.test(t.crossing || '') && t['crossing:markings'] !== 'no';
  const SIGNALS = (t) => !!t && (t.highway === 'traffic_signals' || t.crossing === 'traffic_signals' || t['crossing:signals'] === 'yes');
  for (const st of streets) {
    if (st.ring) {
      // ring: lane lines only
      for (let k = 1; k < st.lanes; k++) {
        const off = -st.half + (k * 2 * st.half) / st.lanes;
        for (let s = 0; s < st.len; s += DASH + GAP) for (let u = s; u < Math.min(st.len, s + DASH); u += 0.5) {
          const qa = along(st.line, st.cum, u), qb = along(st.line, st.cum, Math.min(st.len, u + 0.5));
          seg([qa.p[0] + qa.nx * off, qa.p[1] + qa.ny * off], [qb.p[0] + qb.nx * off, qb.p[1] + qb.ny * off]);
        }
      }
      continue;
    }
    const L = (q, o) => [q.p[0] + q.nx * o, q.p[1] + q.ny * o];
    const edgeIn = st.half - 0.15;
    const gaps = [];
    // junctions: lines stop short of the other streets at an end, and at crossroads (a T keeps the through lines)
    const clearAt = (id) => Math.max(0, ...(atNode.get(id) || []).filter((j) => streets[j] !== st).map((j) => streets[j].half + streets[j].side)) + 0.8;
    st.nodes.forEach((id, i) => {
      const a = arms.get(id) || 0, isEnd = i === 0 || i === st.nodes.length - 1;
      if (a < 3 && !ringOf.has(id)) return;
      const cl = clearAt(id), s = st.nodeS[i];
      if (isEnd) gaps.push(i === 0 ? [0, cl] : [st.len - cl, st.len]);
      else if (a >= 4) gaps.push([s - cl, s + cl]);
    });
    // stop line across the lanes that drive in direction dir (+1 = along the line) just before station s
    const stopLine = (s, dir, dashed = false) => {
      const sStop = s - dir * 0.6;
      if (sStop < 0.3 || sStop > st.len - 0.3) return;
      const a = st.oneway ? -st.half + 0.2 : 0, b = st.oneway ? st.half - 0.2 : -dir * (st.half - 0.2); // right of the centre line
      const lo = Math.min(a, b), hi = Math.max(a, b);
      for (const dd of dashed ? [0] : [-0.15, 0, 0.15]) {
        const qq = along(st.line, st.cum, sStop - dir * dd);
        if (dashed) for (let o = lo; o < hi; o += 1.0) seg(L(qq, o), L(qq, Math.min(hi, o + 0.5)));
        else seg(L(qq, lo), L(qq, hi));
      }
      nStop++;
    };
    const dirsOf = (t) => {
      if (st.oneway) return [st.reverse ? -1 : 1];
      const d = t['traffic_signals:direction'] || t.direction || '';
      return d === 'forward' ? [1] : d === 'backward' ? [-1] : [1, -1];
    };
    const pole = (s, dir) => {
      const q = along(st.line, st.cum, Math.max(0, Math.min(st.len, s - dir * 1.0)));
      const off = -dir * (st.half + 0.7); // on the pavement, right of the direction of travel
      poles.push([q.p[0] + q.nx * off, q.p[1] + q.ny * off, Math.atan2(-q.ty * dir, -q.tx * dir)]); // facing the traffic
    };
    const marked = st.nodes.map((id) => MARKED(furniture.get(id)));
    st.nodes.forEach((id, i) => {
      const t = furniture.get(id);
      if (!t) return;
      const s = st.nodeS[i];
      if (marked[i]) {
        const sa = Math.max(0, s - CROSS_W / 2), sb = Math.min(st.len, s + CROSS_W / 2);
        if (sb - sa > 2) {
          const A = along(st.line, st.cum, sa), Bq = along(st.line, st.cum, sb);
          crossings.push([L(A, edgeIn), L(A, -edgeIn), L(Bq, -edgeIn), L(Bq, edgeIn)]);
          gaps.push([sa - 1, sb + 1]);
          nZebra++;
        }
        if (SIGNALS(t)) for (const d of dirsOf(t)) { const sx = d > 0 ? sa : sb; stopLine(sx, d); pole(sx, d); }
      } else if (SIGNALS(t)) {
        // traffic lights before a junction: the stop line goes before a crossing within 8 m, if there is one
        for (const d of dirsOf(t)) {
          let sStop = s, best = 8;
          st.nodes.forEach((_, j) => { const dd = Math.abs(st.nodeS[j] - s); if (marked[j] && dd < best) { best = dd; sStop = st.nodeS[j] - (d * CROSS_W) / 2; } });
          stopLine(sStop, d);
          pole(sStop, d);
        }
      } else if (t.highway === 'stop' || t.highway === 'give_way') {
        // the sign guards the junction ahead: travel towards the nearer end
        const d = st.oneway ? (st.reverse ? -1 : 1) : t.direction === 'backward' ? -1 : t.direction === 'forward' ? 1 : s > st.len / 2 ? 1 : -1;
        stopLine(s, d, t.highway === 'give_way');
      }
    });
    // lines along the street, outside the gaps
    gaps.sort((a, b) => a[0] - b[0]);
    const spans = [];
    let cur = 1.5;
    for (const [a, b] of gaps) { if (a > cur) spans.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < st.len - 1.5) spans.push([cur, st.len - 1.5]);
    const lns = [];
    const width = 2 * st.half - (st.parking ? 2.2 : 0); // the moving lanes, without the parking lane
    if (st.oneway) { for (let k = 1; k < st.lanes; k++) lns.push([-width / 2 + (k * width) / st.lanes, true]); }
    else if (width >= 5.5) {
      lns.push([0, st.lanes < 4]);
      const per = Math.floor(st.lanes / 2);
      for (let k = 1; k < per; k++) { lns.push([(k * width) / st.lanes, true]); lns.push([-(k * width) / st.lanes, true]); }
    }
    if (!st.town && st.half >= 2.5) { lns.push([st.half - 0.3, false]); lns.push([-st.half + 0.3, false]); }
    for (const [s0, s1] of spans) for (const [off, dashed] of lns) {
      if (s1 - s0 < 3) continue;
      for (let s = s0; s < s1; s += dashed ? DASH + GAP : 1.0) {
        const e = Math.min(s1, s + (dashed ? DASH : 1.0));
        if (e - s < 0.3) continue;
        for (let u = s; u < e; u += 0.5) {
          const qa = along(st.line, st.cum, u), qb = along(st.line, st.cum, Math.min(e, u + 0.5));
          seg([qa.p[0] + qa.nx * off, qa.p[1] + qa.ny * off], [qb.p[0] + qb.nx * off, qb.p[1] + qb.ny * off]);
        }
      }
    }
  }
  log(`  ${roundabouts.length} roundabouts; ${streets.length} streets (${streets.filter((s) => s.town).length} in town), ${(nRoad * res * res / 1e4).toFixed(1)} ha of carriageway, ${nZebra} zebra crossings, ${nStop} stop lines, ${poles.length} traffic light poles, ${paint.length} paint pieces`);
  return { road, crossings, paint, poles, roundabouts, lines: streets.map((s) => ({ line: s.line, motorway: s.motorway })) };
}
