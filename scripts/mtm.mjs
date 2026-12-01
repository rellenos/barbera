// AMB Metropolitan Topographic Map 1:1000 (MTM, flight 2023), read from the public map service with
// ArcGIS REST queries (vector features with Z). Each feature carries its MTM level ("Nivell", e.g. C_VORERA).
// Results are cached per layer in data/raw/mtm-<layer>.json.
import fs from 'node:fs';
import path from 'node:path';

export const MTM_URL = 'https://geoportal.amb.cat/geoserveisapp/rest/services/Cartografia/topografia_1000_25831/MapServer';
export const MTM_LAYERS = {
  servicesLines: 6, servicesPoints: 7, servicesPolys: 8,
  vegPoints: 10, vegLines: 11, vegPolys: 12,
  builtLines: 20, builtPolys: 21,
  roads: 23, water: 25,
};
const UA = 'barbera-3d build script';
const MAX = 2000;

async function query(layer, box, extra = {}) {
  const p = new URLSearchParams({
    where: '1=1', geometry: box.join(','), geometryType: 'esriGeometryEnvelope', inSR: '25831', outSR: '25831',
    spatialRel: 'esriSpatialRelIntersects', outFields: 'OBJECTID,Nivell,CellName,Rotation,CellScale_x,CellScale_y',
    returnGeometry: 'true', returnZ: 'true', f: 'json', ...extra,
  });
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(`${MTM_URL}/${layer}/query`, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() });
      const j = await res.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 200));
      return j;
    } catch (e) {
      if (i === 3) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
}
async function count(layer, box) {
  return (await query(layer, box, { returnCountOnly: 'true', returnGeometry: 'false' })).count;
}

// All features of a layer inside the box; boxes with too many features are split in four.
export async function fetchMtmLayer(layer, frame, rawDir, log) {
  const cache = path.join(rawDir, `mtm-${layer}.json`);
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const seen = new Map();
  const walk = async (box, depth) => {
    const n = await count(layer, box);
    if (!n) return;
    if (n > MAX * 0.9 && depth < 8) {
      const [x0, y0, x1, y1] = box, xm = (x0 + x1) / 2, ym = (y0 + y1) / 2;
      for (const b of [[x0, y0, xm, ym], [xm, y0, x1, ym], [x0, ym, xm, y1], [xm, ym, x1, y1]]) await walk(b, depth + 1);
      return;
    }
    const j = await query(layer, box);
    for (const f of j.features) seen.set(f.attributes.OBJECTID, f);
  };
  await walk([frame.minE, frame.minN, frame.maxE, frame.maxN], 0);
  const out = [...seen.values()].map((f) => ({ n: f.attributes.Nivell, c: f.attributes.CellName || undefined, r: f.attributes.Rotation || undefined, g: f.geometry }));
  log(`  MTM layer ${layer}: ${out.length} features`);
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}
