// Ground image tiles: a pyramid of 512 px indexed PNGs rendered from the surface raster (scripts/ground.mjs),
// with zebra crossings and road markings painted in at the finest levels, and anti-aliased edges; the levels
// coarser than z = 6 are the average of their four children (like mipmaps), so places look the same at all
// distances
// (each tile has its own palette of up to 255 colours: the class colours plus the blends along the edges).
//   level z covers ROOT / 2^z metres per tile; z = 6 is 128 m = 0.25 m per pixel, z = 7 is 64 m = 0.125 m per pixel
//   tile (x, y) at level z: east from frame.minE + x * S, south from frame.maxN - y * S
//   files: public/tiles/<z>/<x>_<y>.png; tiles that are entirely outside the municipality are not written
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SURFACE, PALETTE } from './ground.mjs';

export const TILE_PX = 512;
export const ROOT = 8192;
export const MAX_Z = 7; // 0.125 m/px, only where there are streets (see URBAN_MIN)
// alpha of a pixel = 128 + 4 x surface code of the strongest class there (0 = outside): the viewer reads it with
// texelFetch to choose the material, while the colour channels keep the smooth, anti-aliased edges
const SURFACE_ALPHA = (code) => (code ? 128 + 4 * code : 0);

// ---------- indexed PNG ----------
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// palette: [{ hex, a }]; the alpha of each entry carries the surface class (see SURFACE_ALPHA)
function png8(w, h, idx, palette) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 3; // 8 bit, indexed
  const plte = Buffer.from(palette.flatMap(({ hex }) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16))));
  const trns = Buffer.from(palette.map(({ a }) => a));
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w + 1)] = 0; idx.copy ? idx.copy(raw, y * (w + 1) + 1, y * w, y * w + w) : raw.set(idx.subarray(y * w, y * w + w), y * (w + 1) + 1); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('PLTE', plte),
    chunk('tRNS', trns), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- polygon fill on a tile buffer (pixel centres, even-odd) ----------
function fillPoly(buf, W, H, ring, toPx, set) {
  const pts = ring.map(toPx);
  let minY = Infinity, maxY = -Infinity;
  for (const p of pts) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  const xs = [];
  for (let py = Math.max(0, Math.floor(minY)); py <= Math.min(H - 1, Math.ceil(maxY)); py++) {
    const yc = py + 0.5;
    xs.length = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > yc) !== (yj > yc)) xs.push(xi + ((yc - yi) / (yj - yi)) * (xj - xi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let px = Math.max(0, Math.ceil(xs[k] - 0.5)); px <= Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); px++) set(py * W + px);
    }
  }
}

/**
 * @param grid { w, h, minE, maxN, res } of the surface raster
 * @param surface Uint8Array surface codes
 * @param vec { crossings: [[a, b, c, d] UTM], paint: [[[x, y], ...]] UTM, sleepers: [[a, b, c, d] UTM] }
 * @param road Uint8Array smoothed carriageway field (ground.mjs smoothRoad): its 0.5 contour is the asphalt edge
 */
export function renderTiles(frame, grid, surface, vec, outDir, log, road) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const { w, h, res } = grid;
  const at = (c, r) => (c < 0 || r < 0 || c >= w || r >= h ? 0 : surface[r * w + c]);
  // the road field, bilinear between cell centres (gc, gr in cell units)
  const rf = (c, r) => (c < 0 || r < 0 || c >= w || r >= h ? 0 : road[r * w + c]);
  const field = (gc, gr) => {
    const c0 = Math.floor(gc), r0 = Math.floor(gr), fx = gc - c0, fy = gr - r0;
    return ((rf(c0, r0) * (1 - fx) + rf(c0 + 1, r0) * fx) * (1 - fy) + (rf(c0, r0 + 1) * (1 - fx) + rf(c0 + 1, r0 + 1) * fx) * fy) / 255;
  };
  // class of a cell with the carriageway taken from the smoothed field
  const atS = (c, r) => { const v = at(c, r); const isR = rf(c, r) >= 128; return isR ? SURFACE.road : (v === SURFACE.road ? SURFACE.pavement : v); };
  const W = frame.maxE - frame.minE, H = frame.maxN - frame.minN;
  const N = TILE_PX, N2 = N * 2;
  const rgb = new Float32Array(N * N * 3), cov = new Uint8Array(N2 * N2), covS = new Uint8Array(N2 * N2), out = new Uint8Array(N * N), cls = new Uint8Array(N * N);
  const votes = new Float32Array(32);
  const SIGMA = 0.7; // cells (0.35 m) of smoothing for the class edges at the fine levels
  const G = 1 / (2 * SIGMA * SIGMA);
  const wx = new Float64Array(4), wy = new Float64Array(4), seen = new Uint32Array(32), touched = new Uint8Array(16);
  let stamp = 1;
  const COL = PALETTE.map((hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)));
  const q8 = (x) => Math.round(Math.max(0, Math.min(1, x)) * 8) / 8; // blends in eighths keep the palette small
  // stripes of the crossings: bars 0.5 m wide every metre between the two lines
  const stripes = [];
  for (const [a, b, c, d] of vec.crossings) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const L = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    for (let s = 0.25; s + 0.5 <= len; s += 1) {
      const t0 = s / len, t1 = (s + 0.5) / len;
      stripes.push([L(a, b, t0), L(a, b, t1), L(d, c, t1), L(d, c, t0)]);
    }
  }
  const bbox = (pts) => pts.reduce((m, p) => [Math.min(m[0], p[0]), Math.min(m[1], p[1]), Math.max(m[2], p[0]), Math.max(m[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
  const stripeBoxes = stripes.map(bbox);
  const paintSegs = [];
  for (const line of vec.paint) for (let i = 1; i < line.length; i++) paintSegs.push([line[i - 1], line[i]]);
  const paintBoxes = paintSegs.map(bbox);
  const sleepers = vec.sleepers || [], sleeperBoxes = sleepers.map(bbox);

  const manifest = [];
  let bytes = 0;
  const counts = {};
  // Levels from BASE up are rendered from the raster; the coarser ones are the average of their four children,
  // like the mipmaps of a texture, so a place looks the same from near and far (only less sharp)
  const BASE = 6;
  // render tile (z, tx, ty) from the raster into rgb / cls; false if it is all outside
  function renderOne(z, tx, ty) {
    const S = ROOT / 2 ** z, p = S / N;
    const k = p <= res ? 0 : Math.min(8, Math.ceil(p / res)); // samples per axis for coarse levels
    const pxPerSigma = SIGMA * 1.2533 * (res / p); // distance to the edge in pixels per unit of vote difference
    const e0 = frame.minE + tx * S, n0 = frame.maxN - ty * S; // north-west corner
    let any = false;
    // paint coverage (2x2 subpixels) at the fine levels
    let paintHere = false;
    if (p <= res) {
      const tb = [e0, n0 - S, e0 + S, n0];
      const hit = (b) => b[2] >= tb[0] && b[0] <= tb[2] && b[3] >= tb[1] && b[1] <= tb[3];
      const toPx2 = ([E, Nn]) => [(E - e0) / (p / 2), (n0 - Nn) / (p / 2)];
      const set = (i) => { cov[i] = 1; paintHere = true; };
      cov.fill(0);
      covS.fill(0);
      sleepers.forEach((q, i) => { if (hit(sleeperBoxes[i])) fillPoly(covS, N2, N2, q, toPx2, (j) => { covS[j] = 1; paintHere = true; }); });
      stripes.forEach((q, i) => { if (hit(stripeBoxes[i])) fillPoly(cov, N2, N2, q, toPx2, set); });
      const half = 0.08;
      paintSegs.forEach(([a, b], i) => {
        if (!hit(paintBoxes[i])) return;
        const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1, nx2 = -dy / len * half, ny2 = dx / len * half;
        fillPoly(cov, N2, N2, [[a[0] + nx2, a[1] + ny2], [b[0] + nx2, b[1] + ny2], [b[0] - nx2, b[1] - ny2], [a[0] - nx2, a[1] - ny2]], toPx2, set);
      });
    }
    for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
      const E = e0 + (px + 0.5) * p, Nn = n0 - (py + 0.5) * p;
      // the two strongest classes around the pixel and how far the pixel is from the edge between them
      let A = 0, Bc = 0, wA = 0, wB = 0, roadCov = -1;
      if (!k) {
        // Gaussian vote of the 4x4 nearest cells, weighted by their distance to the exact pixel position:
        // the contour of a blurred class field, so edges come out straight or round, not in 0.5 m steps
        const gc = (E - grid.minE) / res - 0.5, gr = (grid.maxN - Nn) / res - 0.5;
        const c0 = Math.floor(gc) - 1, r0 = Math.floor(gr) - 1;
        for (let t = 0; t < 4; t++) { wx[t] = Math.exp(-((c0 + t - gc) ** 2) * G); wy[t] = Math.exp(-((r0 + t - gr) ** 2) * G); }
        let n = 0;
        // vote among the other classes only; the carriageway comes from the smoothed field below
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
          let c = at(c0 + i, r0 + j);
          if (c === SURFACE.road) c = SURFACE.pavement; // under a removed bump of road: pavement
          if (seen[c] !== stamp) { seen[c] = stamp; votes[c] = 0; touched[n++] = c; }
          votes[c] += wx[i] * wy[j];
        }
        for (let t = 0; t < n; t++) {
          const c = touched[t], v = votes[c];
          if (v > wA) { Bc = A; wB = wA; A = c; wA = v; } else if (v > wB) { Bc = c; wB = v; }
        }
        stamp++;
        // road coverage: distance to the 0.5 contour of the field, in pixels, from the field's gradient
        const f = field(gc, gr);
        const fx = (field(gc + 0.5, gr) - field(gc - 0.5, gr)), fy = (field(gc, gr + 0.5) - field(gc, gr - 0.5));
        const grad = Math.hypot(fx, fy) * (p / res); // per pixel
        roadCov = grad > 1e-4 ? Math.max(0, Math.min(1, 0.5 + (f - 0.5) / grad)) : (f >= 0.5 ? 1 : 0);
      } else {
        // coarse levels: majority over k x k samples of the pixel footprint
        votes.fill(0);
        for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
          const ee = e0 + (px + (sx + 0.5) / k) * p, nn = n0 - (py + (sy + 0.5) / k) * p;
          votes[atS(Math.floor((ee - grid.minE) / res), Math.floor((grid.maxN - nn) / res))]++;
        }
        for (let c = 0; c < 32; c++) { const v = votes[c]; if (v > wA) { Bc = A; wB = wA; A = c; wA = v; } else if (v > wB) { Bc = c; wB = v; } }
      }
      const o = (py * N + px) * 3;
      const rq = roadCov < 0 ? 0 : q8(roadCov);
      if (!A && rq < 0.5) { cls[py * N + px] = 0; rgb[o] = -1; continue; } // outside: transparent
      if (!A) A = SURFACE.pavement;
      any = true;
      let r = COL[A][0], g = COL[A][1], b = COL[A][2];
      const mix = (col, t) => { r += (col[0] - r) * t; g += (col[1] - g) * t; b += (col[2] - b) * t; };
      if (Bc && wB > 0) {
        if (!k) {
          // a ramp of about 1.5 pixels across the edge (anti-aliasing); no separate kerb lines: one-pixel lines
          // along a slanted edge alternate light and dark and read as a saw
          const dist = ((wA - wB) / (wA + wB)) * pxPerSigma;
          mix(COL[Bc], q8(0.5 - dist / 1.5));
        } else {
          mix(COL[Bc], q8(Math.min(0.5, wB / (wA + wB))));
        }
      }
      if (rq > 0) mix(COL[SURFACE.road], rq); // the carriageway over the rest, anti-aliased
      if (rq >= 0.5) A = SURFACE.road;
      cls[py * N + px] = A;
      if (paintHere && A === SURFACE.rail) {
        const i2 = py * 2 * N2 + px * 2, c4 = covS[i2] + covS[i2 + 1] + covS[i2 + N2] + covS[i2 + N2 + 1];
        if (c4) mix(COL[SURFACE.sleeper], c4 / 4);
      }
      if (paintHere && A === SURFACE.road) {
        const i2 = py * 2 * N2 + px * 2, c4 = cov[i2] + cov[i2 + 1] + cov[i2 + N2] + cov[i2 + N2 + 1];
        if (c4) mix(COL[SURFACE.paint], c4 / 4);
      }
      rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b;
    }
    return any;
  }
  // write rgb / cls (as given) as tile (z, tx, ty): per-tile palette, index 0 transparent
  function write(z, tx, ty, rgbT, clsT) {
    let shift = 0, palette, ok = false;
    while (!ok) {
      const map = new Map();
      palette = [{ hex: '#000000', a: 0 }];
      ok = true;
      for (let i = 0; i < N * N; i++) {
        if (rgbT[i * 3] < 0) { out[i] = 0; continue; }
        const rr = (Math.round(rgbT[i * 3]) >> shift) << shift, gg = (Math.round(rgbT[i * 3 + 1]) >> shift) << shift, bb = (Math.round(rgbT[i * 3 + 2]) >> shift) << shift;
        const col = (rr << 16) | (gg << 8) | bb, key = col * 32 + clsT[i];
        let idx = map.get(key);
        if (idx === undefined) {
          if (palette.length >= 256) { ok = false; break; }
          idx = palette.length;
          map.set(key, idx);
          palette.push({ hex: '#' + col.toString(16).padStart(6, '0'), a: SURFACE_ALPHA(clsT[i]) });
        }
        out[i] = idx;
      }
      shift++;
    }
    const file = path.join(outDir, String(z), `${tx}_${ty}.png`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = png8(N, N, Buffer.from(out.buffer, out.byteOffset, out.byteLength), palette);
    fs.writeFileSync(file, data);
    bytes += data.length;
    manifest.push(`${z}/${tx}_${ty}`);
    counts[z] = (counts[z] || 0) + 1;
  }
  const levelSize = (z) => [Math.ceil(W / (ROOT / 2 ** z)), Math.ceil(H / (ROOT / 2 ** z))];
  // build tile (z, tx, ty) and return its { rgb, cls } (null if empty)
  function build(z, tx, ty) {
    const [nx, ny] = levelSize(z);
    if (tx >= nx || ty >= ny) return null;
    if (z === BASE) {
      // the finest level only where there are streets: elsewhere BASE is detailed enough
      for (let c = 0; c < 4 && MAX_Z > BASE; c++) {
        const cx = 2 * tx + (c & 1), cy = 2 * ty + (c >> 1), [mx, my] = levelSize(BASE + 1);
        if (cx >= mx || cy >= my || !renderOne(BASE + 1, cx, cy)) continue;
        let urban = 0;
        for (let i = 0; i < N * N; i++) if (cls[i] === SURFACE.road || cls[i] === SURFACE.pavement || cls[i] === SURFACE.plaza || cls[i] === SURFACE.rail) urban++;
        if (urban >= N * N * 0.04) write(BASE + 1, cx, cy, rgb, cls);
      }
      if (!renderOne(BASE, tx, ty)) return null;
      write(BASE, tx, ty, rgb, cls);
      return { rgb: rgb.slice(), cls: cls.slice() };
    }
    const kids = [0, 1, 2, 3].map((c) => build(z + 1, 2 * tx + (c & 1), 2 * ty + (c >> 1)));
    if (kids.every((kd) => !kd)) return null;
    const R = new Float32Array(N * N * 3), Cl = new Uint8Array(N * N), H2 = N / 2;
    const cnt = new Uint8Array(32);
    let any = false;
    for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
      const kd = kids[(py >= H2 ? 2 : 0) + (px >= H2 ? 1 : 0)], o = (py * N + px) * 3;
      if (!kd) { R[o] = -1; continue; }
      const sx = (px % H2) * 2, sy = (py % H2) * 2;
      let r = 0, g = 0, b = 0, n = 0, best = 0, bc = 0;
      cnt.fill(0);
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
        const q = (sy + j) * N + sx + i;
        if (kd.rgb[q * 3] < 0) continue;
        r += kd.rgb[q * 3]; g += kd.rgb[q * 3 + 1]; b += kd.rgb[q * 3 + 2]; n++;
        const c = kd.cls[q];
        if (++cnt[c] > best) { best = cnt[c]; bc = c; }
      }
      if (n < 2) { R[o] = -1; continue; } // mostly outside: transparent, like the edge of the finer level
      R[o] = r / n; R[o + 1] = g / n; R[o + 2] = b / n;
      Cl[py * N + px] = bc;
      any = true;
    }
    if (!any) return null;
    write(z, tx, ty, R, Cl);
    return { rgb: R, cls: Cl };
  }
  const [n0x, n0y] = levelSize(0);
  for (let ty = 0; ty < n0y; ty++) for (let tx = 0; tx < n0x; tx++) build(0, tx, ty);
  for (let z = 0; z <= MAX_Z; z++) log(`  tiles z${z} (${ROOT / 2 ** z / N} m/px): ${counts[z] || 0}`);
  log(`  ${manifest.length} tiles, ${(bytes / 1048576).toFixed(1)} MB`);
  return { size: TILE_PX, root: ROOT, maxZ: MAX_Z, palette: PALETTE, list: manifest };
}
