// Builds the static data for the 3D view of Barberà del Vallès.
// Sources (all open data):
//   ICGC   municipal boundary 1:5000 and 5 m terrain model (WCS)
//   Catastro INSPIRE buildings: footprint, floors, use, year, dwellings
//   AMB    urban planning (planejament refós): zoning (pcd) and allowed floors (pvl)
//   OSM    streets, rail, water, parks (Overpass)
// Output goes to public/data. Raw downloads are cached in data/raw (pass --refresh to download again).
// Coordinates are ETRS89 / UTM 31N, stored as integer decimetres relative to the scene origin.
import fs from 'node:fs';
import path from 'node:path';
import yauzl from 'yauzl';
import { toUtm, fromUtm } from './utm.mjs';
import { loadLidar, fitPart, cellsInPolygon, detectTrees } from './lidar.mjs';
import { fetchMtmLayer, MTM_LAYERS } from './mtm.mjs';
import { buildGround, isClosed, chainRings, paintPaths } from './ground.mjs';
import { renderTiles } from './tiles.mjs';
import { extractKerbs } from './kerbs.mjs';
import { buildStreets, findRoundabouts } from './streets.mjs';
import { extendBoundary } from './boundary.mjs';
import { buildBridges, bridgeAt, cutAtBridges } from './bridges.mjs';
import { buildTransit } from './transit.mjs';
import { buildPlaces, buildStops } from './places.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const RAW = path.join(ROOT, 'data/raw');
const OUT = path.join(ROOT, 'public/data');
const REFRESH = process.argv.includes('--refresh');
const UA = 'barbera-3d build script';
const log = (...a) => console.log(...a);
fs.mkdirSync(RAW, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

const MUNI_CODE = '08252'; // INE
const MUNIS_URL = 'https://datacloud.icgc.cat/datacloud/divisions-administratives/json_unzip/divisions-administratives-v2r2-municipis-5000-20260120.json';
const CATASTRO_URL = 'https://www.catastro.hacienda.gob.es/INSPIRE/Buildings/08/08252-BARBERA%20DEL%20VALLES/A.ES.SDGC.BU.08252.zip';
// The ICGC proxy appends the resolution to the coverage name: "icc:met" is served as "icc:met5" (5 m terrain model).
const WCS_URL = 'https://geoserveis.icgc.cat/icc_mdt/wcs/service';
const WCS_COVERAGE = 'icc:met';
const AMB_URL = 'https://geoportal.amb.cat/geoserveis/rest/services/qualificacio_refos/MapServer';
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];

// Downloads cover the municipality plus SOURCE_MARGIN (cached in data/raw); the scene itself is the municipality
// plus SCENE_MARGIN, cut along the municipal boundary in the viewer (a model on a plinth).
const SOURCE_MARGIN = 500;
const SCENE_MARGIN = 60;
const DEM_CELL = 5; // m, source grid
const MESH_CELL = 10; // m, terrain mesh grid sent to the browser

// ---------- helpers ----------
async function download(url, file, opts = {}) {
  if (!REFRESH && fs.existsSync(file) && fs.statSync(file).size > 0) return file;
  log('  downloading', url.slice(0, 110));
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, ...opts });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      return file;
    } catch (e) {
      log('   retry', i + 1, e.message);
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw new Error('download failed: ' + url);
}
async function getJson(url, file) {
  await download(url, file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
const dm = (v) => Math.round(v * 10);
function unzip(file, dir) { // flat: every entry goes to dir/<basename>
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      zip.on('entry', (e) => {
        if (e.fileName.endsWith('/')) return zip.readEntry();
        zip.openReadStream(e, (er, rs) => {
          if (er) return reject(er);
          rs.pipe(fs.createWriteStream(path.join(dir, path.basename(e.fileName)))).on('finish', () => zip.readEntry());
        });
      });
      zip.on('end', resolve);
      zip.readEntry();
    });
  });
}

function ringArea(r) { // flat [x,y,...]
  let a = 0;
  for (let i = 0, n = r.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += r[i] * r[j + 1] - r[j] * r[i + 1];
  }
  return a / 2;
}
function pointInRing(x, y, r) {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function pointInPoly(x, y, rings) {
  if (!pointInRing(x, y, rings[0])) return false;
  for (let k = 1; k < rings.length; k++) if (pointInRing(x, y, rings[k])) return false;
  return true;
}
function bboxOf(rings) {
  let a = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of rings) for (let i = 0; i < r.length; i += 2) {
    a = [Math.min(a[0], r[i]), Math.min(a[1], r[i + 1]), Math.max(a[2], r[i]), Math.max(a[3], r[i + 1])];
  }
  return a;
}
// Simple grid index of polygons for point-in-polygon lookups.
function polyIndex(polys, cell = 200) {
  const grid = new Map();
  polys.forEach((p, i) => {
    const b = p.bbox;
    for (let gx = Math.floor(b[0] / cell); gx <= Math.floor(b[2] / cell); gx++)
      for (let gy = Math.floor(b[1] / cell); gy <= Math.floor(b[3] / cell); gy++) {
        const k = gx + ',' + gy;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
  });
  return (x, y) => {
    const list = grid.get(Math.floor(x / cell) + ',' + Math.floor(y / cell)) || [];
    let best = -1, bestArea = Infinity;
    for (const i of list) {
      const p = polys[i];
      if (x < p.bbox[0] || x > p.bbox[2] || y < p.bbox[1] || y > p.bbox[3]) continue;
      if (pointInPoly(x, y, p.rings) && p.area < bestArea) { best = i; bestArea = p.area; }
    }
    return best;
  };
}
function centroid(ring) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n, f = ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
    a += f; cx += (ring[i] + ring[j]) * f; cy += (ring[i + 1] + ring[j + 1]) * f;
  }
  if (Math.abs(a) < 1e-9) return [ring[0], ring[1]];
  return [cx / (3 * a), cy / (3 * a)];
}

// ---------- 1. boundary and scene frame ----------
log('Boundary (ICGC 1:5000)');
const munis = await getJson(MUNIS_URL, path.join(RAW, 'municipis-5000.json'));
const muni = munis.features.find((f) => f.properties.CODIMUNI.startsWith(MUNI_CODE));
const polysLL = muni.geometry.type === 'Polygon' ? [muni.geometry.coordinates] : muni.geometry.coordinates;
// The model is cut along this line, so it is smoothed: zigzags under ~1.5 m go (Douglas–Peucker), then corners are
// rounded (Chaikin, two passes). Everything that is cut (terrain, ground, plinth, trees, kerbs) uses this same line.
function smoothRing(flat) {
  let pts = [];
  for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  if (pts.length > 1 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 0.01) pts.pop();
  // Douglas–Peucker on the closed ring, anchored at the first point and the one farthest from it
  const dp = (a, b, keep) => {
    const [ax, ay] = pts[a], [bx, by] = pts[b % pts.length], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
    let best = -1, bd = 1.5;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len;
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; dp(a, best, keep); dp(best, b, keep); }
  };
  let far = 0, fd = 0;
  pts.forEach((p, i) => { const d = (p[0] - pts[0][0]) ** 2 + (p[1] - pts[0][1]) ** 2; if (d > fd) { fd = d; far = i; } });
  const keep = new Uint8Array(pts.length); keep[0] = keep[far] = 1;
  dp(0, far, keep); dp(far, pts.length, keep);
  pts = pts.filter((_, i) => keep[i]);
  for (let pass = 0; pass < 2; pass++) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    pts = out;
  }
  return pts.flat();
}
let boundaryUtm = polysLL.map((poly) => poly.map((ring) => smoothRing(ring.flatMap(([lon, lat]) => toUtm(lon, lat)))));
const bb = bboxOf(boundaryUtm.flat());
const frameAround = (m, step) => ({
  minE: Math.floor((bb[0] - m) / step) * step,
  minN: Math.floor((bb[1] - m) / step) * step,
  maxE: Math.ceil((bb[2] + m) / step) * step,
  maxN: Math.ceil((bb[3] + m) / step) * step,
});
const srcFrame = frameAround(SOURCE_MARGIN, 100); // what the raw downloads cover
const frame = frameAround(SCENE_MARGIN, 20); // the scene
frame.E0 = Math.round((frame.minE + frame.maxE) / 2);
frame.N0 = Math.round((frame.minN + frame.maxN) / 2);
const inFrame = (x, y) => x >= frame.minE && x <= frame.maxE && y >= frame.minN && y <= frame.maxN;
const inMuni = (x, y) => boundaryUtm.some((rings) => pointInPoly(x, y, rings));
const rel = (x, y) => [dm(x - frame.E0), dm(y - frame.N0)];
const relRing = (r) => { const o = []; for (let i = 0; i < r.length; i += 2) o.push(...rel(r[i], r[i + 1])); return o; };
log('  frame', frame, ((frame.maxE - frame.minE) / 1000).toFixed(1) + ' x ' + ((frame.maxN - frame.minN) / 1000).toFixed(1) + ' km');

// ---------- 2. terrain (ICGC 5 m) ----------
log('Terrain (ICGC MET 5 m, WCS)');
const nx = (srcFrame.maxE - srcFrame.minE) / DEM_CELL, ny = (srcFrame.maxN - srcFrame.minN) / DEM_CELL;
const demFile = path.join(RAW, 'met5.asc');
await download(`${WCS_URL}?SERVICE=WCS&VERSION=1.0.0&REQUEST=GetCoverage&COVERAGE=${WCS_COVERAGE}&CRS=EPSG:25831`
  + `&BBOX=${srcFrame.minE},${srcFrame.minN},${srcFrame.maxE},${srcFrame.maxN}&WIDTH=${nx}&HEIGHT=${ny}&FORMAT=ARCGRID`, demFile);
const dem = (() => {
  const txt = fs.readFileSync(demFile, 'utf8');
  if (!txt.startsWith('NCOLS')) throw new Error('terrain: unexpected response ' + txt.slice(0, 200));
  const lines = txt.split('\n');
  const hdr = {};
  let i = 0;
  for (; i < 6; i++) { const [k, v] = lines[i].trim().split(/\s+/); hdr[k.toUpperCase()] = +v; }
  const vals = new Float32Array(hdr.NCOLS * hdr.NROWS);
  let k = 0;
  for (; i < lines.length; i++) for (const v of lines[i].trim().split(/\s+/)) if (v !== '') vals[k++] = +v;
  // fill nodata with the nearest previous value (rare at the edges)
  for (let j = 0; j < vals.length; j++) if (vals[j] === hdr.NODATA_VALUE) vals[j] = j ? vals[j - 1] : 100;
  return { ...hdr, vals }; // row 0 = north
})();
const demAt = (x, y) => { // bilinear, UTM metres
  const fx = (x - dem.XLLCORNER) / dem.CELLSIZE - 0.5;
  const fy = (dem.YLLCORNER + dem.NROWS * dem.CELLSIZE - y) / dem.CELLSIZE - 0.5;
  const x0 = Math.max(0, Math.min(dem.NCOLS - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(dem.NROWS - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - x0)), ty = Math.max(0, Math.min(1, fy - y0));
  const v = (c, r) => dem.vals[r * dem.NCOLS + c];
  return (v(x0, y0) * (1 - tx) + v(x0 + 1, y0) * tx) * (1 - ty) + (v(x0, y0 + 1) * (1 - tx) + v(x0 + 1, y0 + 1) * tx) * ty;
};
const mx = (frame.maxE - frame.minE) / MESH_CELL + 1, my = (frame.maxN - frame.minN) / MESH_CELL + 1;
let minH = Infinity, maxH = -Infinity;
const meshH = new Float32Array(mx * my);
for (let r = 0; r < my; r++) for (let c = 0; c < mx; c++) {
  const h = demAt(frame.minE + c * MESH_CELL, frame.maxN - r * MESH_CELL);
  meshH[r * mx + c] = h; minH = Math.min(minH, h); maxH = Math.max(maxH, h);
}
const base = Math.floor(minH);
const terrain = new Uint16Array(mx * my);
for (let i = 0; i < terrain.length; i++) terrain[i] = Math.round((meshH[i] - base) * 100); // cm above base
fs.writeFileSync(path.join(OUT, 'terrain.bin'), Buffer.from(terrain.buffer));
log(`  ${mx} x ${my} vertices, ${minH.toFixed(1)}-${maxH.toFixed(1)} m`);

// ---------- 3. urban planning (AMB) ----------
async function ambLayer(layer, fields, file) {
  const cache = path.join(RAW, file);
  if (!REFRESH && fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const url = `${AMB_URL}/${layer}/query?where=1%3D1&geometry=${srcFrame.minE},${srcFrame.minN},${srcFrame.maxE},${srcFrame.maxN}`
      + `&geometryType=esriGeometryEnvelope&inSR=25831&outSR=25831&spatialRel=esriSpatialRelIntersects`
      + `&outFields=${fields}&returnGeometry=true&orderByFields=OBJECTID&resultOffset=${offset}&resultRecordCount=1000&f=json`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    const j = await res.json();
    if (j.error) throw new Error('AMB: ' + JSON.stringify(j.error));
    out.push(...j.features);
    log(`  layer ${layer}: ${out.length}`);
    if (!j.exceededTransferLimit && j.features.length < 1000) break;
  }
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}
log('Urban planning (AMB)');
const quRaw = await ambLayer(0, 'OBJECTID,EQUI_PGM,COLOR,CLAU_URB,DESCRIP,NOMMUNI,REGIM', 'amb-pcd.json');
const vlRaw = await ambLayer(2, 'OBJECTID,PLANTES,CLAU,NOMMUNI', 'amb-pvl.json');
const trames = await getJson(`${AMB_URL}/16?f=json`, path.join(RAW, 'amb-qu-trames.json'));
const palette = {};
for (const u of trames.drawingInfo.renderer.uniqueValueInfos) {
  const c = u.symbol.color;
  palette[u.value] = { c: '#' + c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join(''), a: c[3] / 255, l: u.label };
}
const toPolys = (feats) => feats.filter((f) => f.geometry?.rings?.length).map((f) => {
  // esri rings: outer rings clockwise, holes counter-clockwise; split into polygons
  const polys = [];
  for (const ring of f.geometry.rings) {
    const flat = ring.flat();
    if (ringArea(flat) < 0 || !polys.length) polys.push([flat]); else polys[polys.length - 1].push(flat);
  }
  return polys.map((rings) => ({ a: f.attributes, rings, bbox: bboxOf(rings), area: Math.abs(ringArea(rings[0])) }));
}).flat();
const zonePolys = toPolys(quRaw);
const volPolys = toPolys(vlRaw);
// zone legend: one entry per key+description
const zoneKeys = [];
const zoneKeyIdx = new Map();
for (const p of zonePolys) {
  const k = (p.a.COLOR || p.a.EQUI_PGM || '?') + '|' + (p.a.DESCRIP || '') + '|' + (p.a.CLAU_URB || '');
  if (!zoneKeyIdx.has(k)) {
    zoneKeyIdx.set(k, zoneKeys.length);
    const key = p.a.COLOR || p.a.EQUI_PGM || '?';
    const pal = palette[key] || palette[key.replace(/\*$/, '')] || null;
    zoneKeys.push({ key, desc: p.a.DESCRIP || '', clau: p.a.CLAU_URB || '', color: pal?.c || '#cccccc', alpha: pal ? pal.a : 1, pgm: pal?.l || '' });
  }
  p.z = zoneKeyIdx.get(k);
}
const allowedFloors = (s) => { // "B+2" -> 3, "PB+3" -> 4, "PX+3" -> 4, "B" -> 1; "ED" (existing building) -> -1
  if (!s) return -1;
  const m = String(s).toUpperCase().match(/^(?:P?B|PX)(?:\s*\+\s*(\d+))?/);
  return m ? 1 + (+m[1] || 0) : -1;
};
const zoneAt = polyIndex(zonePolys);
const volAt = polyIndex(volPolys);
log(`  ${zonePolys.length} zone polygons (${zoneKeys.length} classes), ${volPolys.length} volume polygons`);

// ---------- 4. buildings (Catastro INSPIRE) ----------
log('Buildings (Catastro INSPIRE)');
const catDir = path.join(RAW, 'catastro');
fs.mkdirSync(catDir, { recursive: true });
const catZip = await download(CATASTRO_URL, path.join(catDir, 'bu.zip'));
const partFile = path.join(catDir, 'A.ES.SDGC.BU.08252.buildingpart.gml');
if (REFRESH || !fs.existsSync(partFile)) await unzip(catZip, catDir);
const bGml = fs.readFileSync(path.join(catDir, 'A.ES.SDGC.BU.08252.building.gml'), 'utf8');
const pGml = fs.readFileSync(partFile, 'utf8');
const USES = { '1_residential': 0, '2_agriculture': 1, '3_industrial': 2, '4_1_office': 3, '4_2_retail': 4, '4_3_publicServices': 5 };
const buildings = [];
const bIdx = new Map();
for (const m of bGml.matchAll(/<bu-ext2d:Building gml:id="ES\.SDGC\.BU\.([^"]+)">([\s\S]*?)<\/bu-ext2d:Building>/g)) {
  const s = m[2];
  const g = (re) => (s.match(re) || [])[1];
  const year = +(g(/<bu-core2d:beginning>(\d{4})/) || 0);
  const use = USES[g(/<bu-ext2d:currentUse>([^<]+)/)] ?? -1;
  bIdx.set(m[1], buildings.length);
  buildings.push([m[1], use, year, +(g(/<bu-ext2d:numberOfDwellings>(\d+)/) || 0), +(g(/<bu-ext2d:value uom="m2">(\d+)/) || 0), -1]);
}
const parts = [];
const partRings = []; // UTM rings, same order as parts
let skipped = 0;
for (const m of pGml.matchAll(/<bu-ext2d:BuildingPart gml:id="ES\.SDGC\.BU\.([^"]+)_part\d+">([\s\S]*?)<\/bu-ext2d:BuildingPart>/g)) {
  const s = m[2];
  const b = bIdx.get(m[1]);
  if (b === undefined) { skipped++; continue; }
  const rings = [...s.matchAll(/<gml:posList[^>]*>([^<]+)<\/gml:posList>/g)].map((x) => {
    const v = x[1].trim().split(/\s+/).map(Number);
    if (v[0] === v[v.length - 2] && v[1] === v[v.length - 1]) v.length -= 2; // drop closing point
    return v;
  });
  if (!rings.length || rings[0].length < 6) { skipped++; continue; }
  const [cx, cy] = centroid(rings[0]);
  if (!inFrame(cx, cy)) { skipped++; continue; }
  const floors = +((s.match(/numberOfFloorsAboveGround>(\d+)/) || [])[1] || 0);
  const below = +((s.match(/numberOfFloorsBelowGround>(\d+)/) || [])[1] || 0);
  let ground = Infinity;
  for (const r of rings.slice(0, 1)) for (let i = 0; i < r.length; i += 2) ground = Math.min(ground, demAt(r[i], r[i + 1]));
  const zi = zoneAt(cx, cy), vi = volAt(cx, cy);
  if (zi >= 0 && buildings[b][5] < 0) buildings[b][5] = zonePolys[zi].z;
  parts.push([b, floors, below, dm(ground - base), vi >= 0 ? allowedFloors(volPolys[vi].a.PLANTES) : -1, rings.map(relRing)]);
  partRings.push(rings);
}
log(`  ${buildings.length} buildings, ${parts.length} parts (${skipped} skipped)`);

// ---------- 4b. LiDAR: real roof heights and shapes, trees ----------
log('LiDAR (ICGC, AMB flight 2022) and infrared orthophoto');
const lidar = await loadLidar(srcFrame, RAW, log);
const roofKinds = [0, 0, 0, 0];
parts.forEach((p, i) => {
  const fit = fitPart(partRings[i], lidar);
  if (!fit) { roofKinds[3]++; return; }
  p[3] = dm(fit.ground - base);
  const r = fit.roof;
  if (!r) { roofKinds[3]++; return; }
  roofKinds[r.t]++;
  p.push(r.t === 0 ? [0, dm(r.z - base)]
    : [r.t, dm(r.z - base), Math.round(r.s * 1000), Math.round(r.nx * 1000), Math.round(r.ny * 1000), ...rel(r.px, r.py)]);
});
log(`  roofs: ${roofKinds[0]} flat, ${roofKinds[1]} gable, ${roofKinds[2]} shed, ${roofKinds[3]} without LiDAR`);
// trees: never inside a building (footprints grown by one cell)
const bmask = new Uint8Array(lidar.g.w * lidar.g.h);
for (const rings of partRings) for (const i of cellsInPolygon(rings, lidar.g)) {
  bmask[i] = 1; bmask[i - 1] = 1; bmask[i + 1] = 1; bmask[i - lidar.g.w] = 1; bmask[i + lidar.g.w] = 1;
}
const treesAll = detectTrees(lidar, bmask, log); // cut to the edge of the model below, once it is known

// ---------- 5. OSM context ----------
log('OSM (Overpass)');
const corners = [[srcFrame.minE, srcFrame.minN], [srcFrame.maxE, srcFrame.maxN], [srcFrame.minE, srcFrame.maxN], [srcFrame.maxE, srcFrame.minN]]
  .map(([x, y]) => fromUtm(x, y));
const south = Math.min(...corners.map((c) => c[1])), north = Math.max(...corners.map((c) => c[1]));
const west = Math.min(...corners.map((c) => c[0])), east = Math.max(...corners.map((c) => c[0]));
const OSM_QUERY = `[out:json][timeout:120][bbox:${south},${west},${north},${east}];
(
  way["highway"];
  way["railway"~"^(rail|light_rail|subway|platform)$"];
  way["waterway"~"^(river|stream|canal)$"];
  way["natural"~"^(water|wood|scrub|grassland)$"];
  way["landuse"~"^(forest|grass|meadow|farmland|orchard|vineyard|recreation_ground|cemetery|allotments|railway)$"];
  way["leisure"~"^(park|garden|pitch|playground|swimming_pool|sports_centre|golf_course)$"];
  way["amenity"="parking"];
  relation["natural"="water"];
  relation["landuse"~"^(forest|grass|meadow|farmland)$"];
  relation["leisure"="park"];
);
out geom;`;
const osmFile = path.join(RAW, 'osm.json');
let osm = null;
if (!REFRESH && fs.existsSync(osmFile)) osm = JSON.parse(fs.readFileSync(osmFile, 'utf8'));
for (const url of (REFRESH || !osm) && !process.argv.includes('--no-osm') ? OVERPASS : []) {
  try {
    log('  ', url);
    const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(OSM_QUERY), signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    osm = await res.json();
    fs.writeFileSync(osmFile, JSON.stringify(osm));
    break;
  } catch (e) { log('   failed:', e.message); }
}
if (!osm) { log('  WARNING: all Overpass servers failed and there is no cache; streets will be missing'); osm = { elements: [] }; }
// street furniture nodes: pedestrian crossings, traffic lights, stop and give way signs (a separate, small query)
const NODES_QUERY = `[out:json][timeout:90][bbox:${south},${west},${north},${east}];
(
  node["highway"~"^(traffic_signals|crossing|stop|give_way)$"];
  node["crossing"];
  node["railway"="crossing"];
);
out;`;
const nodesFile = path.join(RAW, 'osm-nodes.json');
let osmNodes = null;
if (!REFRESH && fs.existsSync(nodesFile)) osmNodes = JSON.parse(fs.readFileSync(nodesFile, 'utf8'));
for (const url of (REFRESH || !osmNodes) && !process.argv.includes('--no-osm') ? OVERPASS : []) {
  try {
    log('  nodes:', url);
    const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(NODES_QUERY), signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    osmNodes = await res.json();
    fs.writeFileSync(nodesFile, JSON.stringify(osmNodes));
    break;
  } catch (e) { log('   failed:', e.message); }
}
osmNodes = osmNodes || { elements: [] };
log(`  ${osmNodes.elements.length} crossing / signal nodes`);
const classify = (t) => {
  if (t.highway) {
    if (/^(motorway|trunk)(_link)?$/.test(t.highway)) return 'hw1';
    if (/^(primary|secondary)(_link)?$/.test(t.highway)) return 'hw2';
    if (/^(tertiary|unclassified|residential|living_street|service|pedestrian)(_link)?$/.test(t.highway)) return t.area === 'yes' ? 'plaza' : t.highway === 'service' ? 'hw4' : t.highway === 'pedestrian' ? 'hwp' : 'hw3';
    if (/^(footway|path|cycleway|steps|track|bridleway)$/.test(t.highway)) return 'path';
    return null;
  }
  if (t.railway === 'platform') return 'platform';
  if (t.railway) return 'rail';
  if (t.waterway) return 'river';
  if (t.natural === 'water' || t.leisure === 'swimming_pool') return 'water';
  if (t.natural === 'wood' || t.landuse === 'forest') return 'wood';
  if (t.natural === 'scrub' || t.natural === 'grassland' || t.landuse === 'meadow' || t.landuse === 'grass') return 'grass';
  if (/^(farmland|orchard|vineyard|allotments)$/.test(t.landuse)) return 'farm';
  if (t.leisure === 'playground') return 'sand';
  if (t.leisure === 'park' || t.leisure === 'garden' || t.landuse === 'recreation_ground' || t.leisure === 'golf_course') return 'park';
  if (t.leisure === 'pitch' || t.leisure === 'sports_centre') return 'pitch';
  if (t.landuse === 'cemetery') return 'cemetery';
  if (t.landuse === 'railway') return 'railarea';
  if (t.amenity === 'parking') return 'parking';
  return null;
};
const AREA_KINDS = new Set(['sand', 'water', 'wood', 'grass', 'farm', 'park', 'pitch', 'cemetery', 'railarea', 'parking', 'plaza', 'platform']);
const osmOut = [];
const projLine = (geom) => geom.flatMap((p) => rel(...toUtm(p.lon, p.lat)));
for (const e of osm.elements) {
  const k = classify(e.tags || {});
  if (!k) continue;
  const area = AREA_KINDS.has(k) && !(k === 'platform' && e.type === 'way' && e.geometry && (e.geometry[0].lat !== e.geometry.at(-1).lat));
  if (e.type === 'way' && e.geometry) {
    const line = projLine(e.geometry);
    const t = e.tags;
    osmOut.push(area ? { k, r: [line] } : { k, l: line, b: t.bridge ? 1 : 0, t: t.tunnel || t.covered === 'yes' ? 1 : 0, n: t.name || undefined, hw: t.highway, sf: t.surface });
  } else if (e.type === 'relation' && e.members) {
    // the outer ring is often split into several ways: join them end to end (open leftovers are dropped)
    const rings = chainRings(e.members.filter((m) => m.geometry && m.role === 'outer').map((m) => m.geometry.map((p) => toUtm(p.lon, p.lat))))
      .map((r) => r.flatMap((p) => rel(...p)));
    if (rings.length) osmOut.push({ k, r: rings, mp: 1 });
  }
}
log(`  ${osmOut.length} OSM features`);

// ---------- 5b. modelled ground (AMB MTM 1:1000 + Catastro parcels + LiDAR vegetation) ----------
log('Ground model (AMB MTM 1:1000, Catastro parcels)');
const mtm = {};
for (const [k, l] of Object.entries(MTM_LAYERS)) mtm[k] = await fetchMtmLayer(l, srcFrame, RAW, log);
const xy = (pts) => pts.map((p) => [p[0], p[1]]);
const mtmLines = (layer, re) => layer.filter((o) => re.test(o.n) && o.g.paths).flatMap((o) => o.g.paths.map(xy));
const mtmPolys = (layer, re) => layer.filter((o) => re.test(o.n) && o.g.rings).map((o) => o.g.rings.map(xy));
const cpZip = await download('https://www.catastro.hacienda.gob.es/INSPIRE/CadastralParcels/08/08252-BARBERA%20DEL%20VALLES/A.ES.SDGC.CP.08252.zip', path.join(catDir, 'cp.zip'));
const cpFile = path.join(catDir, 'A.ES.SDGC.CP.08252.cadastralparcel.gml');
if (REFRESH || !fs.existsSync(cpFile)) await unzip(cpZip, catDir);
const parcels = [];
for (const m of fs.readFileSync(cpFile, 'utf8').matchAll(/<cp:CadastralParcel [\s\S]*?<\/cp:CadastralParcel>/g)) {
  const rings = [...m[0].matchAll(/<gml:posList[^>]*>([^<]+)<\/gml:posList>/g)].map((x) => {
    const v = x[1].trim().split(/\s+/).map(Number), r = [];
    for (let i = 0; i < v.length; i += 2) r.push([v[i], v[i + 1]]);
    return r;
  });
  if (rings.length) parcels.push(rings);
}
const fromRel = (flat) => { const r = []; for (let i = 0; i < flat.length; i += 2) r.push([frame.E0 + flat[i] / 10, frame.N0 + flat[i + 1] / 10]); return r; };
const vegNdvi = 128 + Math.round(0.2 * 127);
const lg = lidar.g;
const lowVeg = (x, y) => {
  const c = Math.floor((x - srcFrame.minE) / 1), r = Math.floor((srcFrame.maxN - y) / 1);
  if (c < 0 || r < 0 || c >= lg.w || r >= lg.h) return false;
  const i = r * lg.w + c, hgt = lidar.dsm[i] - lidar.dtm[i];
  return lidar.ndvi[i] >= vegNdvi && hgt < 1.5;
};
const roadLines = mtm.roads;
const wayLine = (e) => e.geometry.map((p) => toUtm(p.lon, p.lat));
// the street network: OSM car ways (parking aisles and driveways left out); those on bridges or in tunnels are
// not drawn on the ground (bridges are 3D decks, see below)
const carWays = osm.elements.filter((e) => e.type === 'way' && e.geometry && e.nodes && e.tags && e.tags.area !== 'yes'
  && /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/.test(e.tags.highway)
  && !/^(parking_aisle|driveway|drive-through)$/.test(e.tags.service || ''))
  .map((e) => ({ id: e.id, tags: e.tags, nodes: e.nodes, line: wayLine(e) }));
const groundWays = carWays.filter((w) => !(w.tags.bridge && w.tags.bridge !== 'no') && !(w.tags.tunnel && w.tags.tunnel !== 'no') && w.tags.covered !== 'yes');
const furniture = new Map(osmNodes.elements.filter((n) => n.tags).map((n) => [n.id, n.tags]));
const osmFoot = osm.elements.filter((e) => e.type === 'way' && e.geometry && e.tags && /^(footway|path|cycleway|pedestrian|track|bridleway|steps)$/.test(e.tags.highway) && e.tags.area !== 'yes')
  .map((e) => ({ tags: e.tags, line: wayLine(e) }));
const roundabouts = findRoundabouts(groundWays);
// the edge of the model: the boundary, pushed out over the buildings and streets it would cut
{
  const ext = extendBoundary(boundaryUtm, frame, partRings, groundWays.filter((w) => !/^(motorway|trunk)/.test(w.tags.highway)).map((w) => w.line), roundabouts, log);
  if (ext) boundaryUtm = ext.map((poly) => poly.map((ring) => smoothRing(ring.flat())));
}
// bridges (scripts/bridges.mjs): the streets and the ballast are not drawn on the ground under them
log('Bridges');
const bridges = buildBridges(osm.elements.filter((e) => e.type === 'way' && e.geometry && e.tags && e.tags.bridge).map((e) => ({ tags: e.tags, line: wayLine(e) })), demAt, log);
const railTracks = mtmLines(roadLines, /^C_FERROCARRIL_VIA_AMPLA$/);
const railGround = cutAtBridges(railTracks, bridges, ['rail']);
const { grid: surfGrid, surface, surfaceAt, nearBlock } = buildGround(frame, {
  municipality: boundaryUtm.map((poly) => poly.map((r) => { const o = []; for (let i = 0; i < r.length; i += 2) o.push([r[i], r[i + 1]]); return o; })),
  blocks: mtmPolys(mtm.builtPolys, /^U_ILLA/),
  parcels,
  buildings: partRings.map((rings) => rings.map((r) => { const o = []; for (let i = 0; i < r.length; i += 2) o.push([r[i], r[i + 1]]); return o; })),
  barriers: mtmLines(roadLines, /^C_(VORERA|VORAL|LIMIT_PAVIMENT|ALTRES_CARRETERES_ASFALTADES|AUTOPISTES_AUTOVIES|TANCA_PROTECCIO_VIAL)$/),
  axes: mtmLines(roadLines, /^E_EIX_(VIA_URBANA_PAVIMENTADA|CARRETERA|AUTOPISTA_AUTOVIA)$/),
  ruralAxes: [
    ...mtmLines(roadLines, /^E_EIX_VIA_URBANA_PAVIMENTADA$/).map((line) => ({ line, half: 2.5 })),
    ...mtmLines(roadLines, /^E_EIX_CARRETERA$/).map((line) => ({ line, half: 3 })),
    ...mtmLines(roadLines, /^E_EIX_AUTOPISTA_AUTOVIA$/).map((line) => ({ line, half: 5 })),
  ],
  pools: mtmLines(mtm.water, /^H_PISCINA_MARGE_INTERIOR$/).filter(isClosed),
  ponds: chainRings(mtmLines(mtm.water, /^H_BASSA_(OBRA_MARGE_INTERIOR|TERRA)$/)),
  lawns: chainRings(mtmLines(mtm.vegLines, /^V_(PARTERRE_GESPA|JARDI)$/)),
  dirt: chainRings(mtmLines(roadLines, /^C_LIMIT_ESPLANADA_TERRA$/)),
  rail: railGround,
  osmAreas: osmOut.filter((o) => o.r).map((o) => ({ k: o.k, rings: o.r.map(fromRel) })),
  osmLines: osmOut.filter((o) => o.l).map((o) => ({ k: o.k, t: o.t, line: fromRel(o.l) })),
}, lowVeg, log);
// ground tiles
const inside = (line) => line.every(([x, y]) => inMuni(x, y));
log('Ground tiles');
fs.rmSync(path.join(OUT, 'ground.bin'), { force: true });
fs.rmSync(path.join(OUT, 'ground.json'), { force: true });
// streets of standard widths along the road axes, with their markings (replaces the measured carriageway)
log('Streets');
const streets = buildStreets(surfGrid, surface, nearBlock, groundWays, furniture, log);
// paths through parks and fields: OSM foot and cycle ways and tracks, MTM unpaved tracks
log('Paths');
{
  const UNPAVED = /^(dirt|sand|gravel|compacted|ground|unpaved|fine_gravel|earth|grass|mud|pebblestone|woodchips|rock)$/;
  const HALF = { track: 1.5, path: 0.75, footway: 1.0, cycleway: 1.0, pedestrian: 1.5, bridleway: 1.0 };
  const paths = osmFoot.filter((f) => HALF[f.tags.highway] && !f.tags.tunnel && !f.tags.bridge).map((f) => ({
    line: f.line, half: HALF[f.tags.highway],
    unpaved: f.tags.surface ? UNPAVED.test(f.tags.surface) : /^(track|path|bridleway)$/.test(f.tags.highway),
  }));
  for (const line of mtmLines(roadLines, /^E_EIX_(CAMI|VIA_URBANA_NO_PAVIMENTADA)$/)) paths.push({ line, half: 1.5, unpaved: true });
  paintPaths(surfGrid, surface, paths, log);
}
{
  const WATERISH = new Set([5, 16, 17]); // water, rail, river (ground.mjs SURFACE)
  const trees = treesAll.filter(([x, y]) => inMuni(x, y) && !WATERISH.has(surfaceAt(x, y)));
  log(`  ${trees.length} trees inside the model (${treesAll.filter(([x, y]) => inMuni(x, y)).length - trees.length} on water or tracks dropped)`);
  const treeBuf = new Float32Array(trees.length * 5);
  trees.forEach(([x, y, z, h, r], i) => {
    treeBuf.set([x - frame.E0, y - frame.N0, (Number.isFinite(z) ? z : demAt(x, y)) - base, h, r], i * 5);
  });
  fs.writeFileSync(path.join(OUT, 'trees.bin'), Buffer.from(treeBuf.buffer));
}
const roadField = streets.road;
const inside2 = ([a, b]) => inMuni(...a) && inMuni(...b);
const tiles = renderTiles(frame, surfGrid, surface, { crossings: streets.crossings.filter((q) => q.every(([x, y]) => inMuni(x, y))), paint: streets.paint.filter(inside2) },
  path.join(ROOT, 'public/tiles'), log, roadField);
log('Kerbs');
{
  // kerbs.bin: Uint32 count, then per run Uint32 points and Int16 x, y (dm from the scene origin)
  const runs = extractKerbs(surfGrid, surface, log, roadField).filter((r) => r.every(([x, y]) => inMuni(x, y)));
  const parts = [Buffer.from(new Uint32Array([runs.length]).buffer)];
  for (const r of runs) {
    parts.push(Buffer.from(new Uint32Array([r.length]).buffer));
    const a = new Int16Array(r.length * 2);
    r.forEach(([x, y], i) => { a[i * 2] = dm(x - frame.E0); a[i * 2 + 1] = dm(y - frame.N0); });
    parts.push(Buffer.from(a.buffer));
    if (a.byteLength % 4) parts.push(Buffer.alloc(4 - (a.byteLength % 4)));
  }
  fs.writeFileSync(path.join(OUT, 'kerbs.bin'), Buffer.concat(parts));
}
{
  // rails.bin: Uint32 count, then per track Uint32 points and Int16 x, y, bridge, t (x, y in dm from the scene
  // origin; on a bridge, its index in bridges.json + 1 and the fraction along it x 10000, else 0, 0), every
  // metre, cut at the edge of the model
  const runs = [];
  for (const line of railTracks) {
    let cur = [];
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const len = cum.at(-1), n = Math.max(1, Math.ceil(len));
    let seg = 1;
    for (let k = 0; k <= n; k++) {
      const s0 = (len * k) / n;
      while (seg < line.length - 1 && cum[seg] < s0) seg++;
      const a = line[seg - 1], b = line[seg], L = cum[seg] - cum[seg - 1] || 1e-9, t = Math.max(0, Math.min(1, (s0 - cum[seg - 1]) / L));
      const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      if (!inMuni(p[0], p[1])) { if (cur.length > 1) runs.push(cur); cur = []; continue; }
      const on = bridgeAt(bridges, ['rail'], p, (b[0] - a[0]) / L, (b[1] - a[1]) / L);
      cur.push([p[0], p[1], on ? bridges.indexOf(on.b) + 1 : 0, on ? Math.round(on.t * 10000) : 0]);
    }
    if (cur.length > 1) runs.push(cur);
  }
  const parts = [Buffer.from(new Uint32Array([runs.length]).buffer)];
  for (const r of runs) {
    parts.push(Buffer.from(new Uint32Array([r.length]).buffer));
    const a = new Int16Array(r.length * 4);
    r.forEach(([x, y, bi, t], i) => { a.set([dm(x - frame.E0), dm(y - frame.N0), bi, t], i * 4); });
    parts.push(Buffer.from(a.buffer));
    if (a.byteLength % 4) parts.push(Buffer.alloc(4 - (a.byteLength % 4)));
  }
  fs.writeFileSync(path.join(OUT, 'rails.bin'), Buffer.concat(parts));
  log(`  rails.bin: ${runs.length} tracks`);
}
{
  // bridges.json: one entry per bridge (the rails refer to them by index): kind, half width, lanes, one way,
  // e = the two ends [x, y, x, y] (the viewer takes the deck heights there from its terrain) and ps = the pieces
  // inside the model, points [x, y, t x 1000] (dm from the origin; t = fraction along the deck), x = the streets
  // and tracks that pass under it, [x, y, t x 1000]; j = joints with other decks: [at the start, at the end
  // (-1 = on the ground), then joints of decks ending on its side]
  const out = bridges.map((b) => {
    const ps = [];
    let cur = [];
    const flush = () => { if (cur.length > 1) ps.push(cur.flat()); cur = []; };
    for (const [x, y, , t] of b.pts) { if (inMuni(x, y)) cur.push([dm(x - frame.E0), dm(y - frame.N0), Math.round(t * 1000)]); else flush(); }
    flush();
    const A = b.pts[0], B = b.pts.at(-1);
    // what passes under it (streets and tracks on the ground): the deck must clear them, x = [x, y, t x 1000]
    const x = [];
    for (const line of [...groundWays.map((g) => g.line), ...railGround]) for (let i = 1; i < line.length; i++) for (let j = 1; j < b.pts.length; j++) {
      const p = line[i - 1], q = line[i], u = b.pts[j - 1], v = b.pts[j];
      const r = [q[0] - p[0], q[1] - p[1]], w = [v[0] - u[0], v[1] - u[1]], den = r[0] * w[1] - r[1] * w[0];
      if (Math.abs(den) < 1e-9) continue;
      const ta = ((u[0] - p[0]) * w[1] - (u[1] - p[1]) * w[0]) / den, tb = ((u[0] - p[0]) * r[1] - (u[1] - p[1]) * r[0]) / den;
      if (ta < 0 || ta > 1 || tb < 0 || tb > 1) continue;
      const t = u[3] + (v[3] - u[3]) * tb;
      if (t > 0.08 && t < 0.92) x.push([dm(u[0] + w[0] * tb - frame.E0), dm(u[1] + w[1] * tb - frame.N0), Math.round(t * 1000)]);
    }
    return { k: b.k, h: +b.half.toFixed(2), l: b.lanes, o: b.oneway ? 1 : 0, e: [dm(A[0] - frame.E0), dm(A[1] - frame.N0), dm(B[0] - frame.E0), dm(B[1] - frame.N0)], j: [b.ja, b.jb, ...(b.joints || [])], x: x.flat(), ps };
  });
  fs.writeFileSync(path.join(OUT, 'bridges.json'), JSON.stringify(out));
  log(`  bridges.json: ${out.filter((b) => b.ps.length).length} decks in the model`);
}
{
  // signals.json: traffic light poles [x, y (dm from the origin), heading (centi-radians)]
  const out = streets.poles.filter(([x, y]) => inMuni(x, y)).flatMap(([x, y, a]) => [dm(x - frame.E0), dm(y - frame.N0), Math.round(a * 100)]);
  fs.writeFileSync(path.join(OUT, 'signals.json'), JSON.stringify(out));
  log(`  signals.json: ${out.length / 3} traffic lights`);
}
// ---------- public transport lines (Xarxa, https://xarxa.deiyx.cat) ----------
log('Transport lines (Xarxa)');
{
  const XARXA = 'https://xarxa.deiyx.cat/data/';
  const get = async (name) => {
    const file = path.join(RAW, 'xarxa-' + name);
    if (!REFRESH && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    try {
      const res = await fetch(XARXA + name, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const txt = await res.text();
      fs.writeFileSync(file, txt);
      return JSON.parse(txt);
    } catch (e) {
      log('   ' + name + ' failed:', e.message);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    }
  };
  const lines = await get('lines.geojson'), index = await get('index.json');
  let out = [];
  if (lines && index) {
    const transit = buildTransit(lines.features, index, {
      road: carWays.map((w) => ({ id: 'w' + w.id, line: w.line })),
      rail: railTracks.map((line, i) => ({ id: 't' + i, line })),
    }, toUtm, inMuni, log);
    out = transit.map((t) => ({ ...t, p: t.p.map((pc) => pc.flatMap(([x, y]) => [dm(x - frame.E0), dm(y - frame.N0)])) }));
  }
  fs.writeFileSync(path.join(OUT, 'xarxa.json'), JSON.stringify(out));
  log(`  xarxa.json: ${out.length} lines`);
  if (index) {
    const stops = buildStops(index, toUtm, inMuni, log);
    fs.writeFileSync(path.join(OUT, 'stops.json'), JSON.stringify(stops.map((t) => ({ ...t, x: dm(t.x - frame.E0), y: dm(t.y - frame.N0) }))));
  }
}

// ---------- places: public buildings, services, infrastructure (scripts/places.mjs) ----------
log('Places (OSM, Generalitat, Wikidata)');
{
  const cached = async (name, fetcher) => {
    const file = path.join(RAW, name);
    if (!REFRESH && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    try { const j = await fetcher(); fs.writeFileSync(file, JSON.stringify(j)); return j; } catch (e) {
      log('   ' + name + ' failed:', e.message);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    }
  };
  const POI_QUERY = `[out:json][timeout:90][bbox:${south},${west},${north},${east}];
(
  nwr["amenity"~"^(townhall|school|college|kindergarten|hospital|clinic|doctors|library|police|fire_station|post_office|marketplace|community_centre|social_centre|theatre|arts_centre|cinema|place_of_worship|courthouse|bus_station|social_facility|childcare|music_school|events_venue)$"];
  nwr["leisure"~"^(sports_centre|stadium|swimming_pool)$"]["name"];
  nwr["railway"="station"]; nwr["shop"="mall"]; nwr["landuse"="cemetery"];
  nwr["man_made"~"^(water_tower|wastewater_plant|water_works)$"]; nwr["power"="substation"]["name"];
  nwr["tourism"~"^(museum|attraction)$"]; nwr["historic"]; nwr["office"="government"];
);
out center tags;`;
  const osmPoi = await cached('osm-poi.json', async () => {
    for (const url of [...OVERPASS, 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']) {
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(POI_QUERY), signal: AbortSignal.timeout(150000) });
        if (res.ok) return await res.json();
      } catch { /* next mirror */ }
    }
    throw new Error('all Overpass servers failed');
  });
  const gencat = await cached('gencat-equipaments.json', async () => {
    const u = 'https://analisi.transparenciacatalunya.cat/resource/8gmd-gz7i.json?' + new URLSearchParams({ $where: "poblacio = 'Barberà del Vallès'", $limit: '1000' });
    const res = await fetch(u, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  });
  const wikidata = await cached('wikidata-barbera.json', async () => {
    const q = 'SELECT ?item ?itemLabel ?coord WHERE { ?item wdt:P131 wd:Q13916 ; wdt:P625 ?coord . SERVICE wikibase:label { bd:serviceParam wikibase:language "ca,es,en". } }';
    const res = await fetch('https://query.wikidata.org/sparql?' + new URLSearchParams({ query: q }), { headers: { 'User-Agent': UA, Accept: 'application/sparql-results+json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  });
  const src = {
    osm: [...(osmPoi?.elements || []), ...osm.elements.filter((e) => e.type === 'way' && e.geometry && e.tags?.name && (e.tags.leisure || e.tags.amenity))]
      .filter((e) => e.tags).map((e) => ({ tags: e.tags, lon: e.lon ?? e.center?.lon ?? (e.geometry && e.geometry.reduce((a, g) => a + g.lon, 0) / e.geometry.length), lat: e.lat ?? e.center?.lat ?? (e.geometry && e.geometry.reduce((a, g) => a + g.lat, 0) / e.geometry.length) })).filter((e) => e.lat != null),

    gen: (gencat || []).filter((e) => e.poblacio === 'Barberà del Vallès'),
    wd: (wikidata?.results?.bindings || []).map((b) => {
      const m = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(b.coord.value);
      return m && { id: b.item.value.split('/').pop(), label: b.itemLabel.value, lon: +m[1], lat: +m[2] };
    }).filter(Boolean),
  };
  // the tallest thing within 12 m (LiDAR surface minus terrain), so the pin floats over the roof
  const top = (x, y) => {
    let best = 0;
    for (let dy = -12; dy <= 12; dy += 3) for (let dx = -12; dx <= 12; dx += 3) {
      const c = Math.floor(x + dx - srcFrame.minE), r = Math.floor(srcFrame.maxN - (y + dy));
      if (c < 0 || r < 0 || c >= lidar.g.w || r >= lidar.g.h) continue;
      const v = lidar.dsm[r * lidar.g.w + c] - demAt(x + dx, y + dy);
      if (Number.isFinite(v) && v < 120) best = Math.max(best, v);
    }
    return best;
  };
  const places = buildPlaces(src, toUtm, inMuni, top, log);
  fs.writeFileSync(path.join(OUT, 'places.json'), JSON.stringify(places.map((p) => ({ ...p, x: dm(p.x - frame.E0), y: dm(p.y - frame.N0), h: dm(p.h) }))));
}

// edge of the model: the boundary every 4 m, with the ground class just inside (for the top of the plinth)
const edge = boundaryUtm.flatMap((poly) => poly.map((flat) => {
  const pts = [], cl = [];
  const n = flat.length / 2;
  for (let i = 0; i < n; i++) {
    const ax = flat[i * 2], ay = flat[i * 2 + 1], bx = flat[((i + 1) % n) * 2], by = flat[((i + 1) % n) * 2 + 1];
    const len = Math.hypot(bx - ax, by - ay), steps = Math.max(1, Math.ceil(len / 4));
    const nx = -(by - ay) / (len || 1), ny = (bx - ax) / (len || 1);
    for (let s = 0; s < steps; s++) {
      const x = ax + ((bx - ax) * s) / steps, y = ay + ((by - ay) * s) / steps;
      // whichever side is inside the municipality
      const side = inMuni(x + nx * 1.5, y + ny * 1.5) ? 1 : -1;
      pts.push(...rel(x, y));
      cl.push(surfaceAt(x + side * nx * 1.2, y + side * ny * 1.2));
    }
  }
  return { p: pts, c: cl };
}));

// ---------- 6. write ----------
const meta = {
  name: 'Barberà del Vallès',
  generated: new Date().toISOString().slice(0, 10),
  frame,
  terrain: { nx: mx, ny: my, cell: MESH_CELL, base, minH, maxH },
  boundary: boundaryUtm.map((poly) => poly.map(relRing)),
  edge,
  tiles,
  uses: ['Residencial', 'Agrari', 'Industrial', 'Oficines', 'Comercial', 'Serveis públics'],
  zones: zoneKeys,
  sources: ['ICGC', 'Catastro', 'AMB', 'OpenStreetMap'],
};
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta));
fs.writeFileSync(path.join(OUT, 'buildings.json'), JSON.stringify({ b: buildings, p: parts }));
// only what touches the scene (coordinates already relative, in dm)
const fx0 = dm(frame.minE - frame.E0), fx1 = dm(frame.maxE - frame.E0), fy0 = dm(frame.minN - frame.N0), fy1 = dm(frame.maxN - frame.N0);
const touches = (flat) => {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (let i = 0; i < flat.length; i += 2) { a = Math.min(a, flat[i]); c = Math.max(c, flat[i]); b = Math.min(b, flat[i + 1]); d = Math.max(d, flat[i + 1]); }
  return c >= fx0 && a <= fx1 && d >= fy0 && b <= fy1;
};
fs.writeFileSync(path.join(OUT, 'zones.json'), JSON.stringify(zonePolys.map((p) => ({ z: p.z, r: p.rings.map(relRing) })).filter((p) => touches(p.r[0]))));
fs.writeFileSync(path.join(OUT, 'osm.json'), JSON.stringify(osmOut.filter((o) => touches(o.l || o.r[0]))));
for (const f of fs.readdirSync(OUT)) log('  ', f, (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0) + ' KB');
