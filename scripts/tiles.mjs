// Ground image tiles: a pyramid of 512 px indexed PNGs rendered from the surface raster (scripts/ground.mjs),
// with zebra crossings, road markings and kerbs painted in at the finest levels.
//   level z covers ROOT / 2^z metres per tile; z = MAX_Z is 128 m = 0.25 m per pixel
//   tile (x, y) at level z: east from frame.minE + x * S, south from frame.maxN - y * S
//   files: public/tiles/<z>/<x>_<y>.png; tiles that are entirely outside the municipality are not written
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SURFACE, PALETTE } from './ground.mjs';

export const TILE_PX = 512;
export const ROOT = 8192;
export const MAX_Z = 6;

// ---------- indexed PNG ----------
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png8(w, h, idx, palette) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 3; // 8 bit, indexed
  const plte = Buffer.from(palette.flatMap((hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16))));
  const trns = Buffer.from([0]); // index 0 is transparent, the rest opaque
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
 * @param vec { crossings: [[a, b, c, d] UTM], paint: [[[x, y], ...]] UTM }
 */
export function renderTiles(frame, grid, surface, vec, outDir, log) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const { w, h, res } = grid;
  const at = (c, r) => (c < 0 || r < 0 || c >= w || r >= h ? 0 : surface[r * w + c]);
  const W = frame.maxE - frame.minE, H = frame.maxN - frame.minN;
  const M = 1; // margin pixels for the kerb pass
  const B = TILE_PX + 2 * M;
  const buf = new Uint8Array(B * B), out = new Uint8Array(TILE_PX * TILE_PX);
  const votes = new Float32Array(32);
  const isSide = (v) => v === SURFACE.pavement || v === SURFACE.green || v === SURFACE.pitch || v === SURFACE.plaza;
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

  const manifest = [];
  let bytes = 0;
  for (let z = 0; z <= MAX_Z; z++) {
    const S = ROOT / 2 ** z, p = S / TILE_PX;
    const nx = Math.ceil(W / S), ny = Math.ceil(H / S);
    const k = p <= res ? 0 : Math.min(8, Math.ceil(p / res)); // samples per axis for coarse levels
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const e0 = frame.minE + tx * S, n0 = frame.maxN - ty * S; // north-west corner
      let any = false;
      for (let py = 0; py < B; py++) for (let px = 0; px < B; px++) {
        const E = e0 + (px - M + 0.5) * p, N = n0 - (py - M + 0.5) * p;
        let v;
        if (!k) {
          // bilinear vote of the four nearest cells: smooth edges below the 0.5 m cell size
          const gc = (E - grid.minE) / res - 0.5, gr = (grid.maxN - N) / res - 0.5;
          const c0 = Math.floor(gc), r0 = Math.floor(gr), fx = gc - c0, fy = gr - r0;
          const a00 = at(c0, r0), a10 = at(c0 + 1, r0), a01 = at(c0, r0 + 1), a11 = at(c0 + 1, r0 + 1);
          votes[a00] = 0; votes[a10] = 0; votes[a01] = 0; votes[a11] = 0;
          votes[a00] += (1 - fx) * (1 - fy); votes[a10] += fx * (1 - fy); votes[a01] += (1 - fx) * fy; votes[a11] += fx * fy;
          v = a00;
          for (const c of [a10, a01, a11]) if (votes[c] > votes[v]) v = c;
        } else {
          // majority over k x k samples of the pixel footprint
          votes.fill(0);
          let best = 0;
          for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
            const ee = e0 + (px - M + (sx + 0.5) / k) * p, nn = n0 - (py - M + (sy + 0.5) / k) * p;
            const c = at(Math.floor((ee - grid.minE) / res), Math.floor((grid.maxN - nn) / res));
            votes[c]++;
            if (votes[c] > votes[best]) best = c;
          }
          v = best;
        }
        buf[py * B + px] = v;
        if (v) any = true;
      }
      if (!any) continue;
      const toPx = ([E, N]) => [(E - e0) / p + M, (n0 - N) / p + M];
      if (p <= res) {
        const tb = [e0 - M * p, n0 - S - M * p, e0 + S + M * p, n0 + M * p];
        const hit = (b) => b[2] >= tb[0] && b[0] <= tb[2] && b[3] >= tb[1] && b[1] <= tb[3];
        const paintRoad = (i) => { if (buf[i] === SURFACE.road) buf[i] = SURFACE.paint; };
        stripes.forEach((q, i) => { if (hit(stripeBoxes[i])) fillPoly(buf, B, B, q, toPx, paintRoad); });
        const half = Math.max(0.08, p * 0.55);
        paintSegs.forEach(([a, b], i) => {
          if (!hit(paintBoxes[i])) return;
          const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1, nx2 = -dy / len * half, ny2 = dx / len * half;
          fillPoly(buf, B, B, [[a[0] + nx2, a[1] + ny2], [b[0] + nx2, b[1] + ny2], [b[0] - nx2, b[1] - ny2], [a[0] - nx2, a[1] - ny2]], toPx, paintRoad);
        });
      }
      // kerbs at the finest level: a light stone line on the pavement side, a dark line on the road side
      for (let py = 0; py < TILE_PX; py++) for (let px = 0; px < TILE_PX; px++) {
        const i = (py + M) * B + px + M;
        let v = buf[i];
        if (z === MAX_Z && (v === SURFACE.road || isSide(v))) {
          const nb = [buf[i - 1], buf[i + 1], buf[i - B], buf[i + B]];
          if (isSide(v) && nb.some((u) => u === SURFACE.road || u === SURFACE.paint)) v = SURFACE.kerb;
          else if (v === SURFACE.road && nb.some(isSide)) v = SURFACE.kerbShadow;
        }
        out[py * TILE_PX + px] = v;
      }
      const file = path.join(outDir, String(z), `${tx}_${ty}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const data = png8(TILE_PX, TILE_PX, Buffer.from(out.buffer, out.byteOffset, out.byteLength), PALETTE);
      fs.writeFileSync(file, data);
      bytes += data.length;
      manifest.push(`${z}/${tx}_${ty}`);
    }
    log(`  tiles z${z} (${p} m/px): ${manifest.filter((m) => m.startsWith(z + '/')).length}`);
  }
  log(`  ${manifest.length} tiles, ${(bytes / 1048576).toFixed(1)} MB`);
  return { size: TILE_PX, root: ROOT, maxZ: MAX_Z, palette: PALETTE, list: manifest };
}
