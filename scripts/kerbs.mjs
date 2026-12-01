// Kerbs along the edge of the carriageway, as polylines for 3D kerb stones in the viewer.
// The edge is the 0.5 contour of the road mask blurred with the same Gaussian the ground tiles use for their class
// edges (scripts/tiles.mjs), so the stones sit exactly on the edge of the asphalt drawn in the tiles. Only edges
// with pavement, green, a pitch or a plaza on the other side are kerbs. Each run is oriented with the road on its
// left (looking along the run, in E/N coordinates).
import { contours } from 'd3-contour';
import { SURFACE } from './ground.mjs';

const TILE = 80; // cells per side (40 m)
const SIGMA = 0.7; // cells, as in tiles.mjs

function clipRect(ring, x0, y0, x1, y1) {
  let pts = ring;
  const edges = [[(p) => p[0] >= x0, (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= y0, (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0]],
    [(p) => p[1] <= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]]];
  for (const [inside, cut] of edges) {
    if (!pts.length) break;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i + pts.length - 1) % pts.length], b = pts[i];
      if (inside(b)) { if (!inside(a)) out.push(cut(a, b)); out.push(b); } else if (inside(a)) out.push(cut(a, b));
    }
    pts = out;
  }
  return pts;
}
// Douglas–Peucker on an open polyline
function simplifyLine(pts, tol) {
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

export function extractKerbs(grid, surface, log, road) {
  const { w, h, res, minE, maxN } = grid;
  const at = (c, r) => (c < 0 || r < 0 || c >= w || r >= h ? 0 : surface[r * w + c]);
  const side = (v) => v === SURFACE.pavement || v === SURFACE.green || v === SURFACE.pitch || v === SURFACE.plaza;
  const k = [-2, -1, 0, 1, 2].map((d) => Math.exp(-(d * d) / (2 * SIGMA * SIGMA)));
  const ks = k.reduce((a, b) => a + b, 0);
  const N = TILE + 2; // one cell of overlap on each side
  const contour = contours().size([N, N]).thresholds([0.5]);
  const vals = new Float64Array(N * N), tmp = new Float64Array(N * (N + 4));
  const runs = [];
  const toM = (c0, r0) => ([gx, gy]) => [minE + (c0 + gx) * res, maxN - (r0 + gy) * res];
  for (let tr = 0; tr * TILE < h; tr++) for (let tc = 0; tc * TILE < w; tc++) {
    const c0 = tc * TILE - 1, r0 = tr * TILE - 1;
    // the smoothed carriageway field (the same edge as the ground tiles)
    let anyRoad = false;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const c = c0 + x, r = r0 + y;
      const v = c < 0 || r < 0 || c >= w || r >= h ? 0 : road[r * w + c] / 255;
      vals[y * N + x] = v;
      if (v > 0.5) anyRoad = true;
    }
    if (!anyRoad) continue;
    const [mp] = contour(vals);
    // d3 pixel x covers [x, x + 1]: cell centre at x + 0.5; the tile spans [1, N - 1] in contour coordinates
    const m = toM(c0 - 0.5 + 0.5, r0 - 0.5 + 0.5);
    for (const poly of mp.coordinates) for (const ring of poly) {
      const r = clipRect(ring.slice(0, -1), 1, 1, N - 1, N - 1);
      if (r.length < 2) continue;
      const pts = r.map(m);
      // keep segments that are real kerbs and not along the tile border
      const onBorder = (p) => p[0] === 1 || p[0] === N - 1 || p[1] === 1 || p[1] === N - 1;
      let run = null, dir = 0;
      const flush = () => { if (run && run.length >= 2) runs.push(dir < 0 ? run.reverse() : run); run = null; };
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length], ga = r[i], gb = r[(i + 1) % r.length];
        if (onBorder(ga) && onBorder(gb)) { flush(); continue; }
        const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, nx = -dy / len * 0.8, ny = dx / len * 0.8;
        const cl = at(Math.floor((mx + nx - minE) / res), Math.floor((maxN - my - ny) / res));
        const cr = at(Math.floor((mx - nx - minE) / res), Math.floor((maxN - my + ny) / res));
        // road on the left of a -> b
        const roadAt = (x, y) => { const c = Math.floor((x - minE) / res), r = Math.floor((maxN - y) / res); return c >= 0 && r >= 0 && c < w && r < h && road[r * w + c] >= 128; };
        const sideAt = (cls) => side(cls) || cls === SURFACE.road; // a removed bump of road is pavement now
        const rl = roadAt(mx + nx, my + ny), rr = roadAt(mx - nx, my - ny);
        let ok = 0;
        if (rl && !rr && sideAt(cr)) ok = 1; else if (rr && !rl && sideAt(cl)) ok = -1;
        if (!ok) { flush(); continue; }
        if (run && ok !== dir) flush(); // runs are reversed at the end if the road is on their right
        if (!run) { run = [a]; dir = ok; }
        run.push(b);
      }
      flush();
    }
  }
  const out = runs.map((r) => simplifyLine(r, 0.06)).filter((r) => r.length >= 2);
  log(`  ${out.length} kerb runs`);
  return out;
}
