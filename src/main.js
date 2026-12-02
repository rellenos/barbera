// Barberà des del cel: terrain (ICGC), buildings (Catastro), planning (AMB) and streets (OSM) in a Three.js scene.
// Scene units are metres. x = easting - E0, z = -(northing - N0), y = height above meta.terrain.base.
import './style.css';
import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { N8AOPass } from 'n8ao';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

const $ = (id) => document.getElementById(id);
const DATA = import.meta.env.BASE_URL + 'data/';

// ---------- building colour modes ----------
const USE_COLORS = ['#ecd2b0', '#c9bf78', '#9db4cc', '#b7a3dc', '#e8906f', '#79c29b'];
const UNKNOWN = '#d4d2ce';
const AGE = [
  { to: 1939, c: '#4b2a7b', l: 'Abans de 1940' },
  { to: 1959, c: '#8c3b8c', l: '1940–1959' },
  { to: 1974, c: '#cf4f6c', l: '1960–1974' },
  { to: 1989, c: '#f07f4f', l: '1975–1989' },
  { to: 2004, c: '#f6b94a', l: '1990–2004' },
  { to: 9999, c: '#f3e27a', l: '2005 o després' },
];
const FLOORS = [
  { to: 1, c: '#eef3f8', l: '1 planta' },
  { to: 2, c: '#cbdcec', l: '2' },
  { to: 4, c: '#93b8da', l: '3–4' },
  { to: 7, c: '#5a8fc2', l: '5–7' },
  { to: 10, c: '#2f63a0', l: '8–10' },
  { to: 99, c: '#16376b', l: '11 o més' },
];
const POTENTIAL = [
  { test: (d) => d < 0, c: '#d6455d', l: 'Més plantes de les permeses' },
  { test: (d) => d === 0, c: '#efe6d8', l: 'Al màxim permès' },
  { test: (d) => d === 1, c: '#bfe0b0', l: '1 planta més' },
  { test: (d) => d === 2, c: '#7cc174', l: '2 plantes més' },
  { test: (d) => d >= 3, c: '#2f8f4e', l: '3 o més' },
];
const MODES = {
  real: { hint: 'Aspecte aproximat: façanes de colors clars, teulada de teula als terrats inclinats, terrats plans de rajola i coberta metàl·lica a la indústria. Colors inventats, no són dades.' },
  us: { hint: 'Ús principal segons el Cadastre.' },
  any: { hint: 'Any de construcció segons el Cadastre.' },
  alcada: { hint: 'Plantes sobre rasant de cada part de l\'edifici.' },
  potencial: { hint: 'Plantes que permet el planejament (AMB) menys les construïdes. Indicatiu: només on hi ha volumetria definida, i les parts del Cadastre no sempre coincideixen amb les del plànol.' },
};

// ---------- ground styles ----------
const GROUND = {
  base: '#ebe5d9', outside: 'rgba(235,229,217,.55)',
  farm: '#e4ddc0', grass: '#d3e1b8', wood: '#abc890', park: '#bedb9f', pitch: '#c9e0ad', water: '#a8cde2',
  cemetery: '#cbd6bd', railarea: '#ddd6ca', parking: '#dcd8d1', plaza: '#f4f0e8', platform: '#cfc8bc',
  roadCase: '#d2c8b8', road: '#fbf8f2', path: '#d9cdb9', rail: '#7d7872', river: '#8fc0dc',
};
const ROAD_W = { hw1: 20, hw2: 13, hw3: 8.5, hw4: 5, hwp: 7 };

// ---------- state ----------
const state = {
  mode: 'real', ground: 'mapa', year: 2026, playing: false, selected: -1, trees: true, transit: true, places: true, stops: true,
};
let meta, terrain, bdata, zones = [], osm = [], treeData = new Float32Array(0), treeGroup;
let renderer, scene, camera, controls, sun, groundTex, groundCanvas, buildingMesh, buildingMat;
let partStart; // Int32Array, first vertex of each part (+ sentinel)
let heightAt; // (x, z) -> y

// ---------- loading ----------
const progress = (t, f) => { $('ld-text').textContent = t; $('ld-bar').style.width = Math.round(f * 100) + '%'; };
async function load() {
  progress('Carregant dades…', .05);
  const [m, t, b, z, o] = await Promise.all([
    fetch(DATA + 'meta.json').then((r) => r.json()),
    fetch(DATA + 'terrain.bin').then((r) => r.arrayBuffer()),
    fetch(DATA + 'buildings.json').then((r) => r.json()),
    fetch(DATA + 'zones.json').then((r) => r.json()).catch(() => []),
    fetch(DATA + 'osm.json').then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch(DATA + 'trees.bin').then((r) => (r.ok ? r.arrayBuffer() : new ArrayBuffer(0))).catch(() => new ArrayBuffer(0)),
  ]).then((all) => { treeData = new Float32Array(all.pop()); return all; });
  meta = m; terrain = new Uint16Array(t); bdata = b; zones = z; osm = o;
  $('generated').textContent = 'dades de ' + new Date(meta.generated).toLocaleDateString('ca', { month: 'long', year: 'numeric' });
}

// ---------- scene ----------
function setupScene() {
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(maxRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // the scene is static: the shadow map is redrawn only when buildings or trees change (see invalidate(true))
  renderer.shadowMap.autoUpdate = false;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  $('scene').appendChild(renderer.domElement);

  scene = new THREE.Scene();
  // sky: a soft vertical gradient behind everything
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 2; skyCanvas.height = 256;
  const sctx = skyCanvas.getContext('2d'), grad = sctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#cfdcea'); grad.addColorStop(0.55, '#e4e9ee'); grad.addColorStop(1, '#d9d3c8');
  sctx.fillStyle = grad; sctx.fillRect(0, 0, 2, 256);
  const skyTex = new THREE.CanvasTexture(skyCanvas);
  skyTex.colorSpace = THREE.SRGBColorSpace;
  scene.background = skyTex;
  scene.fog = new THREE.Fog(new THREE.Color('#e2e5e8'), 3500, 9000);

  camera = new THREE.PerspectiveCamera(35, innerWidth / innerHeight, 5, 20000);
  controls = new MapControls(camera, renderer.domElement);
  // Map-style navigation: drag pans over the ground, right-drag (or Ctrl/Shift + drag) rotates and tilts,
  // wheel zooms towards the cursor. Touch: one finger pans, two fingers zoom and rotate.
  controls.enableDamping = true;
  controls.dampingFactor = .14;
  controls.rotateSpeed = .55;
  controls.zoomSpeed = 1.3;
  controls.panSpeed = 1;
  controls.minDistance = 60;
  controls.maxDistance = 6500;
  controls.minPolarAngle = 0;
  controls.maxPolarAngle = 1.3;
  controls.screenSpacePanning = false;
  controls.zoomToCursor = true;
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: -1 }; // two fingers: setupTouch() (pinch, twist, tilt)

  // golden morning light: a low warm sun from the south-east and a cool sky, so shadows turn bluish
  scene.add(new THREE.HemisphereLight('#c9dcf2', '#7b6b58', 1.05));
  // the shadow area follows the view (see fitShadow)
  sun = new THREE.DirectionalLight('#ffd6a0', 3.7);
  sun.castShadow = true;
  const s = sun.shadow;
  s.mapSize.setScalar(matchMedia('(pointer: coarse)').matches ? 2048 : 4096); // phones: a quarter of the work
  s.camera.left = -3700; s.camera.right = 3700; s.camera.top = 3700; s.camera.bottom = -3700;
  s.camera.near = 100; s.camera.far = 9000;
  s.bias = -0.0004; s.normalBias = 1.5;
  scene.add(sun, sun.target);

  // ambient occlusion (N8AO): darkens corners, the foot of facades, kerbs and the ground under trees.
  // It renders the scene itself; OutputPass does the tone mapping and colour space at the end.
  const touch = matchMedia('(pointer: coarse)').matches;
  composer = new EffectComposer(renderer);
  aoPass = new N8AOPass(scene, camera, innerWidth, innerHeight);
  Object.assign(aoPass.configuration, {
    aoRadius: 4.5, distanceFalloff: 1.2, intensity: 2.6, color: new THREE.Color('#14202e'),
    gammaCorrection: false, halfRes: touch, screenSpaceRadius: false,
  });
  aoPass.setQualityMode(touch ? 'Performance' : 'Medium');
  composer.addPass(aoPass);
  composer.addPass(new OutputPass());
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(innerWidth, innerHeight);

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
    invalidate();
  });
}

// ---------- terrain ----------
function buildTerrain() {
  const { nx, ny, cell } = meta.terrain;
  const f = meta.frame;
  const x0 = f.minE - f.E0, zN = -(f.maxN - f.N0); // north-west corner
  // the mesh uses every other sample (20 m): the relief is gentle and it is a quarter of the triangles
  const S = 2, mx = Math.floor((nx - 1) / S) + 1, my = Math.floor((ny - 1) / S) + 1;
  const pos = new Float32Array(mx * my * 3), uv = new Float32Array(mx * my * 2);
  for (let r = 0; r < my; r++) for (let c = 0; c < mx; c++) {
    const i = r * mx + c, sc = Math.min(nx - 1, c * S), sr = Math.min(ny - 1, r * S);
    pos[i * 3] = x0 + sc * cell;
    pos[i * 3 + 1] = terrain[sr * nx + sc] / 100;
    pos[i * 3 + 2] = zN + sr * cell;
    uv[i * 2] = sc / (nx - 1);
    uv[i * 2 + 1] = 1 - sr / (ny - 1);
  }
  // only cells near the municipality: a vertex counts if it is inside, and a cell is kept if any vertex
  // around it (one step further) is inside; the exact edge is cut by the texture's alpha
  const inside = new Uint8Array(mx * my);
  for (let r = 0; r < my; r++) for (let c = 0; c < mx; c++) {
    const i = r * mx + c;
    inside[i] = inMuni(pos[i * 3], -pos[i * 3 + 2]) ? 1 : 0;
  }
  const near = (c, r) => {
    for (let dr = -1; dr <= 2; dr++) for (let dc = -1; dc <= 2; dc++) {
      const cc = c + dc, rr = r + dr;
      if (cc >= 0 && rr >= 0 && cc < mx && rr < my && inside[rr * mx + cc]) return true;
    }
    return false;
  };
  const idx = [];
  for (let r = 0; r < my - 1; r++) for (let c = 0; c < mx - 1; c++) {
    if (!near(c, r)) continue;
    const a = r * mx + c, b = a + 1, d = a + mx, e = d + 1;
    idx.push(a, d, b, b, d, e);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();

  groundCanvas = document.createElement('canvas');
  const W = f.maxE - f.minE, H = f.maxN - f.minN;
  // about 1 m per pixel on desktop; phones and small GPUs get 4096
  const max = Math.min(renderer.capabilities.maxTextureSize, matchMedia('(pointer: coarse)').matches ? 4096 : 6144);
  const scale = Math.min(max / W, max / H, 1.5);
  groundCanvas.width = Math.round(W * scale);
  groundCanvas.height = Math.round(H * scale);
  groundCanvas.scale = scale;
  groundTex = new THREE.CanvasTexture(groundCanvas);
  groundTex.colorSpace = THREE.SRGBColorSpace;
  groundTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  // the ground texture is transparent outside the municipality: alphaTest cuts the terrain along the boundary
  const mesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ map: groundTex, alphaTest: 0.5 }));
  terrainMesh = mesh; // the painted canvas: used for the planning view (the other views use tiles)
  mesh.receiveShadow = true;
  scene.add(mesh);

  heightAt = (x, z) => { // bilinear on the mesh grid (20 m, like the mesh)
    const step = cell * S;
    const fc = (x - x0) / step, fr = (z - zN) / step;
    const c = Math.max(0, Math.min(mx - 2, Math.floor(fc))), r = Math.max(0, Math.min(my - 2, Math.floor(fr)));
    const tx = Math.min(1, Math.max(0, fc - c)), ty = Math.min(1, Math.max(0, fr - r));
    const h = (cc, rr) => pos[(rr * mx + cc) * 3 + 1];
    return (h(c, r) * (1 - tx) + h(c + 1, r) * tx) * (1 - ty) + (h(c, r + 1) * (1 - tx) + h(c + 1, r + 1) * tx) * ty;
  };
  buildPlinth(g);
}

// ---------- the municipality as a model on a plinth ----------
const ringsM = () => meta.boundary.map((poly) => poly.map((r) => {
  const out = [];
  for (let i = 0; i < r.length; i += 2) out.push(r[i] / 10, r[i + 1] / 10);
  return out;
}));
let boundaryM; // [[outer, ...holes], ...] flat [E, N, ...] in metres from the origin
function pointInRing(x, y, r) {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const yi = r[i + 1], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < ((r[j] - r[i]) * (y - yi)) / (yj - yi) + r[i]) c = !c;
  }
  return c;
}
function inMuni(x, y) {
  boundaryM ||= ringsM();
  return boundaryM.some((p) => pointInRing(x, y, p[0]) && !p.slice(1).some((h) => pointInRing(x, y, h)));
}
// A slab of constant thickness under the terrain, cut along the (smoothed) municipal boundary:
//   - the top band takes the colour of what is on the surface at the edge (asphalt, pavement, grass, field)
//     with a light line on the edge itself, then three soil strata with a gently wavy border;
//   - the underside is the terrain itself shifted down, cut by the same texture alpha;
//   - a soft drop shadow lies under the model.
const PLINTH_DEPTH = 12;
const STRATA = [ // [depth of the bottom of the band (m), colour]
  [2.4, '#5d4838'], [6.2, '#8c6f51'], [9.6, '#a5875f'], [PLINTH_DEPTH, '#6f5845'],
];
let plinth; // { geo, lip: [[vertex, sample]], samples: [{x, y, c}] }
function buildPlinth(terrainGeo) {
  boundaryM ||= ringsM();
  // edge samples every 4 m with the ground class just inside (from the data); fallback: the boundary itself
  const rings = (meta.edge || boundaryM.flat().map((flat) => ({ p: flat.map((v) => v * 10), c: [] }))).map((e) => {
    const pts = [];
    for (let i = 0; i < e.p.length; i += 2) pts.push({ x: e.p[i] / 10, y: e.p[i + 1] / 10, c: e.c[i / 2] || 0 });
    return pts;
  });
  const pos = [], nrm = [], col = [], lip = [], samples = [];
  const strata = STRATA.map(([d, c]) => [d, new THREE.Color(c)]);
  const shade = (c, k) => c.clone().multiplyScalar(k);
  const wave = (s, k) => 0.45 * Math.sin(s / 31 + k * 1.7) + 0.25 * Math.sin(s / 9.3 + k * 4.1);
  for (const pts of rings) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const dE = b.x - a.x, dN = b.y - a.y, len = Math.hypot(dE, dN);
      if (len < 0.01) continue;
      // outward normal: the side that is not inside the municipality
      let nx = dN / len, nn = -dE / len;
      if (inMuni((a.x + b.x) / 2 + nx, (a.y + b.y) / 2 + nn)) { nx = -nx; nn = -nn; }
      const ta = heightAt(a.x, -a.y) + 0.04, tb = heightAt(b.x, -b.y) + 0.04;
      const sa = s, sb = s + len;
      s = sb;
      // bands from the top: edge line, surface colour, strata
      const bands = [[0, 0.1, 'hi'], [0.1, 0.55, 'lip']];
      let prev = 0.55;
      strata.forEach(([d, c], k) => {
        bands.push([prev, d, c, k]);
        prev = d;
      });
      for (const [d0, d1, kind, k] of bands) {
        // strata borders wave a little along the edge (except the top two and the bottom)
        const w0 = typeof kind === 'string' || d0 <= 0.55 ? 0 : 1, w1 = typeof kind === 'string' || d1 >= PLINTH_DEPTH ? 0 : 1;
        const wv = (sv, kk, on) => (on ? wave(sv, kk) : 0); // (kind is a string for the top bands: no k)
        const a0 = ta - d0 - wv(sa, k, w0), b0 = tb - d0 - wv(sb, k, w0);
        const a1 = ta - d1 - wv(sa, k + 1, w1), b1 = tb - d1 - wv(sb, k + 1, w1);
        const v = pos.length / 3;
        pos.push(a.x, a1, -a.y, b.x, b1, -b.y, b.x, b0, -b.y, a.x, a1, -a.y, b.x, b0, -b.y, a.x, a0, -a.y);
        for (let m = 0; m < 6; m++) nrm.push(nx, 0, -nn);
        if (typeof kind === 'string') {
          // vertices 0, 3, 5 are at a, 1, 2, 4 at b; their samples are pushed right after this loop
          for (let m = 0; m < 6; m++) { col.push(1, 1, 1); lip.push([v + m, samples.length + ([0, 3, 5].includes(m) ? 0 : 1), kind]); }
        } else {
          const top = kind, bot = shade(kind, 0.82);
          for (const c of [bot, bot, top, bot, top, top]) col.push(c.r, c.g, c.b);
        }
      }
      // the surface sample used by this segment's two ends
      const inx = -nx * 1.5, iny = -nn * 1.5;
      samples.push({ x: a.x + inx, y: a.y + iny, c: a.c }, { x: b.x + inx, y: b.y + iny, c: b.c });
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  scene.add(new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })));
  plinth = { geo: g, lip, samples };

  // underside: the terrain itself, PLINTH_DEPTH lower, cut by the same alpha (green channel of the ground texture)
  const under = new THREE.Mesh(terrainGeo, new THREE.MeshLambertMaterial({ color: '#4a3b2f', alphaMap: groundTex, alphaTest: 0.05, side: THREE.DoubleSide }));
  under.position.y = -PLINTH_DEPTH;
  scene.add(under);

  // soft drop shadow: the outline, blurred, on a plane just under the lowest point, pushed away from the sun
  const f = meta.frame, W = f.maxE - f.minE, H = f.maxN - f.minN, pad = 0.25;
  const cv = document.createElement('canvas');
  cv.width = 1024; cv.height = Math.round(1024 * H / W);
  const ctx = cv.getContext('2d');
  const sx = cv.width / (W * (1 + 2 * pad)), ox = f.minE - f.E0 - W * pad, oy = f.maxN - f.N0 + H * pad;
  ctx.shadowColor = 'rgba(30,40,55,1)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetX = cv.width * 2; // draw the shape off-canvas: only its blurred shadow lands on the canvas
  ctx.beginPath();
  for (const poly of boundaryM) for (const r of poly) {
    for (let i = 0; i < r.length; i += 2) {
      const x = (r[i] - ox) * sx - cv.width * 2, y = (oy - r[i + 1]) * sx;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  }
  ctx.fillStyle = '#000';
  ctx.fill('evenodd');
  const tex = new THREE.CanvasTexture(cv);
  let low = Infinity;
  for (const pts of rings) for (const p of pts) low = Math.min(low, heightAt(p.x, -p.y));
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(W * (1 + 2 * pad), H * (1 + 2 * pad)),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.38 }));
  plane.rotation.x = -Math.PI / 2;
  plane.position.set(ox + W * (1 + 2 * pad) / 2 - 70, low - PLINTH_DEPTH - 2, -(oy - H * (1 + 2 * pad) / 2) - 55);
  plane.renderOrder = -1;
  scene.add(plane);
}
// colours of the top band: modelled ground classes, or what the ground texture shows just inside the edge
function paintPlinthEdge() {
  if (!plinth) return;
  const ctx = groundCanvas.getContext('2d', { willReadFrequently: true });
  const f = meta.frame, s = groundCanvas.scale;
  const ox = f.minE - f.E0, oy = f.maxN - f.N0;
  const cols = plinth.samples.map((p) => {
    if (p.c && state.ground !== 'planejament' && meta.tiles) return new THREE.Color(meta.tiles.palette[p.c]);
    const d = ctx.getImageData(Math.round((p.x - ox) * s), Math.round((oy - p.y) * s), 1, 1).data;
    return d[3] ? new THREE.Color(`rgb(${d[0]},${d[1]},${d[2]})`) : new THREE.Color('#8f9a6c');
  });
  const white = new THREE.Color('#ffffff');
  const attr = plinth.geo.attributes.color;
  for (const [v, k, kind] of plinth.lip) {
    let c = cols[k] || white;
    if (kind === 'hi') c = c.clone().lerp(white, 0.55);
    attr.setXYZ(v, c.r, c.g, c.b);
  }
  attr.needsUpdate = true;
}

// ---------- ground texture ----------
function drawGround() {
  const ctx = groundCanvas.getContext('2d');
  const f = meta.frame, s = groundCanvas.scale;
  const ox = f.minE - f.E0, oy = f.maxN - f.N0;
  const px = (X) => (X / 10 - ox) * s, py = (Y) => (oy - Y / 10) * s;
  const pathRing = (r) => {
    ctx.moveTo(px(r[0]), py(r[1]));
    for (let i = 2; i < r.length; i += 2) ctx.lineTo(px(r[i]), py(r[i + 1]));
    ctx.closePath();
  };
  const pathLine = (l) => {
    ctx.moveTo(px(l[0]), py(l[1]));
    for (let i = 2; i < l.length; i += 2) ctx.lineTo(px(l[i]), py(l[i + 1]));
  };
  const fillAreas = (kinds) => {
    for (const k of kinds) {
      ctx.beginPath();
      for (const o of osm) if (o.k === k && o.r) for (const r of o.r) pathRing(r);
      ctx.fillStyle = GROUND[k];
      ctx.fill('evenodd');
    }
  };
  const stroke = (filter, width, color, dash) => {
    ctx.beginPath();
    for (const o of osm) if (o.l && filter(o)) pathLine(o.l);
    ctx.lineWidth = Math.max(1, width * s);
    ctx.strokeStyle = color;
    ctx.setLineDash(dash ? dash.map((d) => d * s) : []);
    ctx.stroke();
    ctx.setLineDash([]);
  };
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  // everything is drawn only inside the municipality; outside stays transparent (cut by alphaTest)
  ctx.clearRect(0, 0, groundCanvas.width, groundCanvas.height);
  ctx.save();
  ctx.beginPath();
  for (const poly of meta.boundary) for (const r of poly) pathRing(r);
  ctx.clip('evenodd');
  ctx.fillStyle = GROUND.base;
  ctx.fillRect(0, 0, groundCanvas.width, groundCanvas.height);

  if (state.ground === 'planejament') {
    fillAreas(['farm', 'wood', 'water']);
    const groups = new Map();
    zones.forEach((zz) => { if (!groups.has(zz.z)) groups.set(zz.z, []); groups.get(zz.z).push(zz); });
    for (const [zi, list] of groups) {
      const zk = meta.zones[zi];
      if (!zk || zk.alpha === 0) continue;
      ctx.beginPath();
      for (const zz of list) for (const r of zz.r) pathRing(r);
      ctx.globalAlpha = .92;
      ctx.fillStyle = zk.color;
      ctx.fill('evenodd');
      ctx.globalAlpha = 1;
      ctx.lineWidth = Math.max(1, .8 * s);
      ctx.strokeStyle = 'rgba(255,255,255,.7)';
      ctx.stroke();
    }
    stroke((o) => o.k === 'rail' && !o.t, 2.2, GROUND.rail);
  } else {
    fillAreas(['farm', 'grass', 'wood', 'park', 'cemetery', 'railarea', 'parking', 'pitch', 'plaza', 'platform', 'water']);
    stroke((o) => o.k === 'river', 7, GROUND.river);
    stroke((o) => o.k === 'path' && !o.t, 2.2, GROUND.path, [3, 2.5]);
    for (const k of ['hw4', 'hw3', 'hwp', 'hw2', 'hw1']) stroke((o) => o.k === k && !o.t, ROAD_W[k] + 2.4, GROUND.roadCase);
    for (const k of ['hw4', 'hw3', 'hwp', 'hw2', 'hw1']) stroke((o) => o.k === k && !o.t, ROAD_W[k], GROUND.road);
    stroke((o) => o.k === 'rail' && !o.t, 3.2, GROUND.rail);
    stroke((o) => o.k === 'rail' && !o.t, 1.4, '#e9e4dc', [6, 6]);
  }

  ctx.restore();
  groundTex.needsUpdate = true;
  paintPlinthEdge();
  invalidate();
}

// ---------- buildings ----------
const partHeight = (floors, use) => {
  if (floors <= 0) return 0.6;
  if (use === 2) return floors === 1 ? 8 : 4.2 * floors; // industrial
  if (use === 4 || use === 5) return floors === 1 ? 6 : 3.8 * floors; // retail, public
  if (use === 1) return 4.5 * floors; // agriculture
  return 3.05 * floors + 1;
};

// Roof from the LiDAR fit (see scripts/lidar.mjs): [0, z] flat; [1, z, s, nx, ny, px, py] gable z - s|d|;
// [2, ...] shed z + s d; d = n · (p - p0). Heights in dm above the terrain base, slope and normal in thousandths.
function roofFunction(roof, y0, fallback) {
  const minTop = y0 + 2;
  if (!roof) { const f = () => fallback; f.d = () => 0; return f; }
  const z = roof[1] / 10;
  if (roof[0] === 0) { const f = () => Math.max(minTop, z); f.d = () => 0; return f; }
  const s = roof[2] / 1000, nx = roof[3] / 1000, ny = roof[4] / 1000, px = roof[5] / 10, py = roof[6] / 10;
  const d = (x, y) => nx * (x - px) + ny * (y - py);
  const f = roof[0] === 1 ? (x, y) => Math.max(minTop, z - s * Math.abs(d(x, y))) : (x, y) => Math.max(minTop, z + s * d(x, y));
  f.d = d;
  return f;
}
// insert the points where the outline crosses the ridge line (d = 0)
function splitAtRidge(ring, d) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const da = d(a.x, a.y), db = d(b.x, b.y);
    out.push(a);
    if ((da > 1e-6 && db < -1e-6) || (da < -1e-6 && db > 1e-6)) {
      const t = da / (da - db);
      out.push(new THREE.Vector2(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t));
    }
  }
  return out;
}
// part of the outline on one side of the ridge (Sutherland–Hodgman against the line d = 0)
function clipHalf(ring, d, side) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const da = side * d(a.x, a.y), db = side * d(b.x, b.y);
    if (da >= -1e-6) out.push(a);
    if ((da > 1e-6 && db < -1e-6) || (da < -1e-6 && db > 1e-6)) {
      const t = da / (da - db);
      out.push(new THREE.Vector2(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t));
    }
  }
  return out;
}

// Realistic look (mode 'real'): the vertex colour is the material colour; the shader adds panels on industrial facades,
// clay tiles on pitched roofs, tiled flat roofs and corrugated metal on industrial buildings, in world space,
// fading with the pixel footprint so far away it is plain colour.
const BUILDING_GLSL = /* glsl */ `
float bHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
vec3 buildingDetail(vec3 base) {
  vec3 P = vWorldB, N = normalize(vNrmB);
  float fw = length(fwidth(P));
  int use = int(vUse + 0.5);
  bool metal = use == 2 || use == 1;
  if (abs(N.y) < 0.5) { // wall
    float k = 1.0 - smoothstep(0.1, 0.45, fw);
    vec2 t = normalize(vec2(-N.z, N.x));
    float u = dot(P.xz, t), hgt = P.y - (vBaseB + 2.0);
    if (metal) { // panels
      float ln = 1.0 - smoothstep(0.0, 0.04 + fw, abs(fract(u / 1.1) - 0.5) * 1.1 - 0.5);
      return base * (1.0 - 0.10 * ln * k);
    }
    return base; // plain rendered wall
  }
  if (vShade < 0.85) { // pitched roof
    vec2 d = normalize(N.xz + vec2(1e-5));
    vec2 q = vec2(dot(P.xz, vec2(-d.y, d.x)), dot(P.xz, d) / max(N.y, 0.3));
    if (metal) {
      float k = 1.0 - smoothstep(0.04, 0.2, fw);
      return base * (0.94 + 0.06 * sin(q.x * 25.13) * k);
    }
    float k = 1.0 - smoothstep(0.03, 0.16, fw);
    float row = q.y / 0.32, ri = floor(row), rf = fract(row);
    float cx = (q.x + mod(ri, 2.0) * 0.11) / 0.22, ci = floor(cx), cf = fract(cx);
    float tileShade = 0.80 + 0.30 * rf;                       // each row of curved tiles gets lighter towards its lower edge
    float joint = 1.0 - 0.35 * (1.0 - smoothstep(0.0, 0.10, rf)); // shadow line under each row
    float vj = 1.0 - 0.12 * (1.0 - smoothstep(0.0, 0.08, min(cf, 1.0 - cf)));
    float varc = 0.90 + 0.20 * bHash(vec2(ri, ci) + vSeed * 31.0);
    float detail = tileShade * joint * vj * varc;
    return base * mix(0.97, detail, k);
  }
  // flat roof
  if (metal) {
    float k = 1.0 - smoothstep(0.04, 0.2, fw);
    return base * (0.95 + 0.05 * sin(P.x * 25.13) * k);
  }
  float k = 1.0 - smoothstep(0.03, 0.2, fw);
  vec2 g = abs(fract(P.xz / 0.3 + 0.5) - 0.5) * 0.3;
  float joint = 1.0 - smoothstep(0.005, 0.005 + fw, min(g.x, g.y));
  float varc = 0.94 + 0.10 * bHash(floor(P.xz / 0.3) + vSeed * 17.0);
  return base * mix(1.0, varc * (1.0 - 0.15 * joint), k);
}
`;

function buildBuildings() {
  const B = bdata.b, P = bdata.p;
  const pos = [], nrm = [], year = [], baseY = [], shade = [], useA = [], seedA = [];
  partStart = new Int32Array(P.length + 1);
  const v2 = (x, y) => new THREE.Vector2(x, y);
  const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _n = new THREE.Vector3();
  for (let pi = 0; pi < P.length; pi++) {
    partStart[pi] = pos.length / 3;
    const [bi, floors, , ground, , rings, roof] = P[pi];
    const bld = B[bi];
    const y0 = ground / 10, yb = y0 - 2;
    const yr = bld[2] || 0;
    // roof height at a point (metres, E/N relative to the scene origin)
    const zOf = roofFunction(roof, y0, y0 + partHeight(floors, bld[1]));
    // rings in metres; outer CCW, holes CW (in E/N)
    let rr = rings.map((r, k) => {
      const pts = [];
      for (let i = 0; i < r.length; i += 2) pts.push(v2(r[i] / 10, r[i + 1] / 10));
      const cw = THREE.ShapeUtils.isClockWise(pts);
      if ((k === 0 && cw) || (k > 0 && !cw)) pts.reverse();
      return pts;
    });
    // a gable roof needs the ridge points on the outline so walls get their triangular gables
    if (roof && roof[0] === 1) rr = [splitAtRidge(rr[0], zOf.d)];
    // walls (top follows the roof)
    for (const ring of rr) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const dE = b.x - a.x, dN = b.y - a.y, len = Math.hypot(dE, dN) || 1;
        const nx = dN / len, nz = dE / len; // right-hand normal in E/N, mapped to x/z (z = -N)
        const ax = a.x, az = -a.y, bx = b.x, bz = -b.y;
        const ya = zOf(a.x, a.y), yb2 = zOf(b.x, b.y);
        pos.push(ax, yb, az, bx, yb, bz, bx, yb2, bz, ax, yb, az, bx, yb2, bz, ax, ya, az);
        for (let k = 0; k < 6; k++) { nrm.push(nx, 0, nz); year.push(yr); baseY.push(yb); shade.push(1); useA.push(bld[1]); seedA.push(seedOf(bi)); }
      }
    }
    // roof: one planar polygon, or the two halves of a gable
    const pieces = roof && roof[0] === 1
      ? [clipHalf(rr[0], zOf.d, 1), clipHalf(rr[0], zOf.d, -1)].filter((p) => p.length >= 3).map((p) => [p])
      : [rr];
    for (const piece of pieces) {
      const tris = THREE.ShapeUtils.triangulateShape(piece[0], piece.slice(1));
      const flat = piece.flat();
      for (const t of tris) {
        const P3 = t.map((k) => [flat[k].x, zOf(flat[k].x, flat[k].y), -flat[k].y]);
        _a.set(P3[1][0] - P3[0][0], P3[1][1] - P3[0][1], P3[1][2] - P3[0][2]);
        _b.set(P3[2][0] - P3[0][0], P3[2][1] - P3[0][1], P3[2][2] - P3[0][2]);
        _n.crossVectors(_a, _b).normalize();
        if (_n.y < 0) _n.negate();
        if (!Number.isFinite(_n.y)) _n.set(0, 1, 0);
        const sh = roof && roof[0] ? 0.8 : 0.92; // pitched roofs darker than flat ones
        for (const p of P3) { pos.push(p[0], p[1], p[2]); nrm.push(_n.x, _n.y, _n.z); year.push(yr); baseY.push(yb); shade.push(sh); useA.push(bld[1]); seedA.push(seedOf(bi)); }
      }
    }
  }
  partStart[P.length] = pos.length / 3;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(pos.length), 3));
  g.setAttribute('aYear', new THREE.Float32BufferAttribute(year, 1));
  g.setAttribute('aBase', new THREE.Float32BufferAttribute(baseY, 1));
  g.setAttribute('aShade', new THREE.Float32BufferAttribute(shade, 1));
  g.setAttribute('aUse', new THREE.Float32BufferAttribute(useA, 1));
  g.setAttribute('aSeed', new THREE.Float32BufferAttribute(seedA, 1));
  g.computeBoundingSphere();

  const uYear = { value: state.year }, uReal = { value: 1 };
  const grow = (shader) => {
    shader.uniforms.uYear = uYear;
    shader.uniforms.uReal = uReal;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aYear;\nattribute float aBase;\nuniform float uYear;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nfloat grow = clamp((uYear - aYear) / 2.0 + 1.0, 0.0, 1.0);\ntransformed.y = mix(aBase, transformed.y, grow);');
    // roofs a little darker than walls (aShade), so their shape reads in every colour mode
    if (shader.fragmentShader.includes('#include <color_fragment>')) {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aShade;\nattribute float aUse;\nattribute float aSeed;\nvarying float vShade;\nvarying float vUse;\nvarying float vSeed;\nvarying float vBaseB;\nvarying vec3 vWorldB;\nvarying vec3 vNrmB;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvShade = aShade; vUse = aUse; vSeed = aSeed; vBaseB = aBase; vNrmB = normal;\nvWorldB = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vShade;\nvarying float vUse;\nvarying float vSeed;\nvarying float vBaseB;\nvarying vec3 vWorldB;\nvarying vec3 vNrmB;\nuniform float uReal;\n' + BUILDING_GLSL)
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vShade;\nif (uReal > 0.5) diffuseColor.rgb = buildingDetail(diffuseColor.rgb);');
    }
  };
  buildingMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  buildingMat.onBeforeCompile = grow;
  buildingMat.userData.uYear = uYear;
  buildingMat.userData.uReal = uReal;
  buildingMesh = new THREE.Mesh(g, buildingMat);
  buildingMesh.castShadow = true;
  buildingMesh.receiveShadow = true;
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = grow;
  buildingMesh.customDepthMaterial = depth;
  scene.add(buildingMesh);
}

// ---------- ground materials (map view) ----------
// The tiles give the base colour with smooth edges, and in their alpha the surface class of each pixel
// (128 + 4 x code, see scripts/tiles.mjs). The shader reads that class with texelFetch and adds the texture of
// the material in world space: asphalt grain and wear, panot paving with joints, mottled grass, soil, ballast and
// water. Fine detail fades out with the pixel footprint (fwidth), so it is crisp close up and never shimmers.
const GROUND_GLSL = /* glsl */ `
varying vec3 vWorldG;
float gHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float gNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), u.x), mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float gFbm(vec2 p) { float v = 0.0, a = 0.5; for (int k = 0; k < 4; k++) { v += a * gNoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return v / 0.9375; }
// 1 on the joints of a grid of square slabs of side s (anti-aliased with the pixel footprint fw)
float gJoints(vec2 p, float s, float wdt, float fw) {
  vec2 q = abs(fract(p / s + 0.5) - 0.5) * s;
  float d = min(q.x, q.y);
  return 1.0 - smoothstep(wdt, wdt + fw * 1.5, d);
}
// classes whose edges are natural (grass, fields, woods, bare ground, paths, water, sand)
bool gSoft(int id) { return id == 3 || id == 5 || id == 7 || id == 8 || id == 9 || id == 10 || id == 11 || id == 14 || id == 15 || id == 17 || id == 23; }
// paving and yards take part in a natural edge when the other side is one (a lawn on a square)
bool gWarp(int id) { return gSoft(id) || id == 2 || id == 6 || id == 18 || id == 19; }
const vec3 G_SUN = vec3(0.709, 0.429, 0.560); // SUN_DIR in the scene (x, y, z)
vec3 groundDetail(int id, vec2 P, float fw) {
  float fine = 1.0 - smoothstep(0.03, 0.25, fw);   // grain-size detail
  float mid = 1.0 - smoothstep(0.08, 0.8, fw);     // slab-size detail
  if (id == 1 || id == 13) { // asphalt
    float wear = gFbm(P * 0.18), spots = gFbm(P * 0.9 + 3.1);
    float grain = (gHash(floor(P * 25.0)) - 0.5) * 0.10 * fine;
    return vec3(0.90 + 0.14 * wear + 0.05 * (spots - 0.5) + grain);
  }
  if (id == 2 || id == 18 || id == 19) { // panot paving, 0.33 m slabs
    vec2 cell = floor(P / 0.33);
    float tint = 0.96 + 0.07 * gHash(cell) * mid + 0.04 * (gFbm(P * 0.3) - 0.5);
    float j = gJoints(P, 0.33, 0.012, fw) * mid;
    float dots = (gHash(floor(P * 30.0)) - 0.5) * 0.05 * fine;
    return vec3((tint + dots) * (1.0 - 0.16 * j));
  }
  if (id == 6) { // yards and courtyards: larger concrete slabs
    float j = gJoints(P, 1.2, 0.02, fw) * mid;
    return vec3((0.95 + 0.08 * gFbm(P * 0.4) + (gHash(floor(P * 20.0)) - 0.5) * 0.05 * fine) * (1.0 - 0.10 * j));
  }
  if (id == 3 || id == 9 || id == 10 || id == 11) { // grass: lush and dry patches, clumps, blades
    float m = gFbm(P * 0.12), m2 = gFbm(P * 0.9 + 7.0), m3 = gFbm(P * 4.0 + 3.0);
    float blades = (gHash(floor(P * 28.0)) - 0.5) * 0.16 * fine + (gHash(floor(P * 9.0)) - 0.5) * 0.08 * mid;
    vec3 dry = vec3(1.12, 1.06, 0.78), lush = vec3(0.82, 0.95, 0.84);
    vec3 c = mix(lush, dry, smoothstep(0.38, 0.78, m + 0.15 * (m2 - 0.5)));
    return c * (0.90 + 0.16 * m2 + 0.08 * (m3 - 0.5) * mid + blades);
  }
  if (id == 4) { // sports pitch: mowing stripes
    float s = step(0.5, fract(P.x / 6.0));
    return vec3(0.95 + 0.07 * s + 0.04 * (gFbm(P * 0.8) - 0.5));
  }
  if (id == 8) { // woodland floor
    float m = gFbm(P * 0.35);
    return vec3(0.78 + 0.30 * m + (gHash(floor(P * 12.0)) - 0.5) * 0.10 * fine);
  }
  if (id == 7 || id == 14 || id == 15 || id == 12) { // fields, bare ground, tracks
    float m = gFbm(P * 0.15), m2 = gFbm(P * 1.3 + 5.0);
    float rows = id == 7 ? 0.04 * sin(P.x * 3.3 + 2.0 * gNoise(P * 0.05)) * mid : 0.0;
    return vec3(0.90 + 0.14 * m + 0.06 * (m2 - 0.5) + rows + (gHash(floor(P * 22.0)) - 0.5) * 0.08 * fine);
  }
  if (id == 16) { // ballast: coarse grey stones
    float st = gHash(floor(P * 14.0));
    return vec3(0.86 + 0.26 * st * mid + 0.06 * (gFbm(P * 0.5) - 0.5));
  }
  if (id == 24) { // concrete sleepers
    return vec3(0.96 + 0.06 * gFbm(P * 4.0));
  }
  if (id == 23) { // sand of playgrounds
    float m = gFbm(P * 0.6);
    return vec3(0.94 + 0.08 * m + (gHash(floor(P * 40.0)) - 0.5) * 0.06 * fine);
  }
  if (id == 5 || id == 17) return vec3(1.0); // water: see groundShader
  if (id == 20) { // worn paint
    return vec3(0.93 + 0.10 * gFbm(P * 3.0));
  }
  return vec3(1.0);
}
`;
function groundShader(shader) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vWorldG;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldG = (modelMatrix * vec4(transformed, 1.0)).xyz;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <map_pars_fragment>', '#include <map_pars_fragment>\n#ifdef GROUND_DETAIL\n' + GROUND_GLSL + GROUND_GLSL_MAP + '\n#endif')
    .replace('#include <map_fragment>', `#include <map_fragment>
#ifdef GROUND_DETAIL
  {
    ivec2 ts = textureSize(map, 0);
    ivec2 tc = clamp(ivec2(vMapUv * vec2(ts)), ivec2(0), ts - 1);
    int id = int(floor((texelFetch(map, tc, 0).a * 255.0 - 128.0) / 4.0 + 0.5));
    vec2 P = mod(vWorldG.xz, 2000.0);
    float fw = length(fwidth(vWorldG.xz));
    // texture units per metre, and the class / colour at a point displaced by (dx, dz) metres
    float uvm = length(fwidth(vMapUv)) / max(fw, 1e-5);
    #define G_TC(d) clamp(ivec2((vMapUv + vec2((d).x, -(d).y) * uvm) * vec2(ts)), ivec2(0), ts - 1)
    #define G_ID(t) int(floor((texelFetch(map, t, 0).a * 255.0 - 128.0) / 4.0 + 0.5))
    // natural edges: between grass, fields, bare ground, woods and water the border is pushed around by noise
    // (about a metre, with a finer wobble), so it looks like a real edge instead of a smooth painted blur
    float near = 1.0 - smoothstep(0.15, 0.6, fw);
    if (near > 0.0 && gWarp(id)) {
      vec2 warp = (vec2(gFbm(P * 0.33), gFbm(P * 0.33 + 17.3)) - 0.5) * 2.2 + (vec2(gNoise(P * 2.1), gNoise(P * 2.1 + 5.2)) - 0.5) * 0.5;
      vec3 cw;
      int iw = gIdAt(vMapUv + vec2(warp.x, -warp.y) * uvm * near, ts, cw);
      if (iw != id && gWarp(iw) && (gSoft(id) || gSoft(iw))) { diffuseColor.rgb = cw; id = iw; }
      // a slightly darker rim where grass meets something else
      if (id == 3 || id == 9 || id == 10 || id == 11) {
        int ir = G_ID(G_TC(warp * near + normalize(warp + 1e-4) * 0.45));
        if (!(ir == 3 || ir == 9 || ir == 10 || ir == 11)) diffuseColor.rgb *= mix(1.0, 0.86, near);
      }
    }
    diffuseColor.rgb *= groundDetail(id, P, fw);
    if (id == 5 || id == 17) {
      // water: deep and shallow tones (shallow near the banks), ripples, the sky mirrored at grazing angles
      // and the sun glinting
      float shore = 0.0;
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.7854;
        vec2 d = vec2(cos(a), sin(a));
        shore += (G_ID(G_TC(d * 1.2)) == id ? 0.0 : 0.6) + (G_ID(G_TC(d * 3.0)) == id ? 0.0 : 0.4);
      }
      shore = clamp(shore / 4.0, 0.0, 1.0);
      vec3 deep = vec3(0.030, 0.105, 0.150), shallow = vec3(0.090, 0.205, 0.215);
      float body = gFbm(P * 0.08 + 2.0);
      diffuseColor.rgb = mix(deep, shallow, shore) * (0.9 + 0.2 * body);
      float e = 0.35;
      vec2 Q = P * 1.3;
      float hx = gFbm(Q + vec2(e, 0.0)) - gFbm(Q - vec2(e, 0.0)), hz = gFbm(Q + vec2(0.0, e)) - gFbm(Q - vec2(0.0, e));
      vec3 Nw = normalize(vec3(-hx * 0.5, 1.0, -hz * 0.5));
      vec3 V = normalize(cameraPosition - vWorldG);
      float fres = 0.03 + 0.97 * pow(1.0 - max(dot(Nw, V), 0.0), 5.0);
      vec3 R = reflect(-V, Nw);
      float glint = pow(max(dot(R, G_SUN), 0.0), 180.0);
      totalEmissiveRadiance += vec3(0.50, 0.62, 0.78) * fres * 0.9 + vec3(1.0, 0.9, 0.75) * glint * 2.5 * near;
      diffuseColor.rgb *= 1.0 - 0.5 * fres;
    }
    #undef G_TC
    #undef G_ID
  }
#endif`);
}

// the class at a point of the tile image: the class with most bilinear weight among the four texels around it,
// so class borders come out as smooth curves instead of texel squares; col = the colour of a texel of that class
const GROUND_GLSL_MAP = /* glsl */ `
int gId4(vec4 c) { return int(floor((c.a * 255.0 - 128.0) / 4.0 + 0.5)); }
int gIdAt(vec2 uv, ivec2 ts, out vec3 col) {
  vec2 f = uv * vec2(ts) - 0.5;
  ivec2 b = ivec2(floor(f));
  vec2 w = fract(f);
  vec4 c0 = texelFetch(map, clamp(b, ivec2(0), ts - 1), 0), c1 = texelFetch(map, clamp(b + ivec2(1, 0), ivec2(0), ts - 1), 0);
  vec4 c2 = texelFetch(map, clamp(b + ivec2(0, 1), ivec2(0), ts - 1), 0), c3 = texelFetch(map, clamp(b + ivec2(1, 1), ivec2(0), ts - 1), 0);
  int i0 = gId4(c0), i1 = gId4(c1), i2 = gId4(c2), i3 = gId4(c3);
  float w0 = (1.0 - w.x) * (1.0 - w.y), w1 = w.x * (1.0 - w.y), w2 = (1.0 - w.x) * w.y, w3 = w.x * w.y;
  float s0 = w0 + (i1 == i0 ? w1 : 0.0) + (i2 == i0 ? w2 : 0.0) + (i3 == i0 ? w3 : 0.0);
  float s1 = w1 + (i0 == i1 ? w0 : 0.0) + (i2 == i1 ? w2 : 0.0) + (i3 == i1 ? w3 : 0.0);
  float s2 = w2 + (i0 == i2 ? w0 : 0.0) + (i1 == i2 ? w1 : 0.0) + (i3 == i2 ? w3 : 0.0);
  float s3 = w3 + (i0 == i3 ? w0 : 0.0) + (i1 == i3 ? w1 : 0.0) + (i2 == i3 ? w2 : 0.0);
  int id = i0; col = c0.rgb; float best = s0;
  if (s1 > best) { best = s1; id = i1; col = c1.rgb; }
  if (s2 > best) { best = s2; id = i2; col = c2.rgb; }
  if (s3 > best) { id = i3; col = c3.rgb; }
  return id;
}
`;

// ---------- ground tiles (scripts/tiles.mjs) ----------
// The ground is the relief cut into square tiles, each with its own image: more detail near the camera, like a
// web map. 'mapa' uses our own tiles (surface classes, crossings, road markings and kerbs, transparent outside
// the municipality); 'foto' the ICGC orthophoto, cut along the boundary with the alpha of the ground canvas.
// One image per place: nothing overlaps, so there are no seams or flickering.
const TILE_SEG = 16; // mesh segments per tile side
const TILE_LOD = 2.4; // a tile splits when the camera is closer than this many times its size
const MAX_TILE_LOADS = 8;
const ORTHO_WMS = 'https://geoserveis.icgc.cat/servei/catalunya/orto-territorial/wms';
let tileLayer, terrainMesh, composer, aoPass;
function setupTiles() {
  const T = meta.tiles;
  if (!T) return;
  const f = meta.frame, W = f.maxE - f.minE, H = f.maxN - f.minN;
  const x0g = f.minE - f.E0, zNg = -(f.maxN - f.N0);
  const exists = new Set(T.list);
  const group = new THREE.Group();
  scene.add(group);
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');
  const textures = new Map(); // "mode|z/x_y" -> { tex, ok, failed, used }
  const meshes = new Map(); // "z/x_y" -> mesh
  const maskTex = groundTex.clone(); // municipality alpha for the orthophoto, read with the second uv set
  maskTex.channel = 1;
  let inFlight = 0, pending = [];
  const key = (z, x, y) => `${z}/${x}_${y}`;
  const bounds = (z, x, y) => {
    const S = T.root / 2 ** z, xa = x0g + x * S, za = zNg + y * S;
    return { xa, xb: xa + S, za, zb: za + S, S };
  };
  const url = (mode, z, x, y) => {
    if (mode === 'foto') {
      const S = T.root / 2 ** z, e0 = f.minE + x * S, n1 = f.maxN - y * S;
      return `${ORTHO_WMS}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ortofoto_color_vigent&STYLES=&CRS=EPSG:25831`
        + `&BBOX=${e0},${n1 - S},${e0 + S},${n1}&WIDTH=${T.size}&HEIGHT=${T.size}&FORMAT=image/jpeg`;
    }
    return `${import.meta.env.BASE_URL}tiles/${z}/${x}_${y}.png`;
  };
  function makeMesh(z, x, y) {
    const b = bounds(z, x, y), n = TILE_SEG, pos = [], nrm = [], uv = [], uv1 = [], idx = [];
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const px = b.xa + (b.S * i) / n, pz = b.za + (b.S * j) / n;
      pos.push(px, heightAt(px, pz), pz);
      // normal from the relief itself (not from the tile's own triangles), so the shading is continuous
      // across tiles and levels instead of each tile looking like a cushion
      const e = 10, gx = (heightAt(px + e, pz) - heightAt(px - e, pz)) / (2 * e), gz = (heightAt(px, pz + e) - heightAt(px, pz - e)) / (2 * e);
      const l = Math.hypot(gx, 1, gz);
      nrm.push(-gx / l, 1 / l, -gz / l);
      uv.push(i / n, 1 - j / n);
      uv1.push((px - x0g) / W, 1 - (pz - zNg) / H);
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, c = a + n + 1;
      idx.push(a, c, a + 1, a + 1, c, c + 1);
    }
    // skirts hide the tiny cracks between neighbours of different detail
    const edge = [];
    for (let i = 0; i < n; i++) edge.push(i);
    for (let j = 0; j < n; j++) edge.push(j * (n + 1) + n);
    for (let i = n; i > 0; i--) edge.push(n * (n + 1) + i);
    for (let j = n; j > 0; j--) edge.push(j * (n + 1));
    const base = pos.length / 3;
    edge.forEach((v) => {
      pos.push(pos[v * 3], pos[v * 3 + 1] - 1.5, pos[v * 3 + 2]);
      nrm.push(nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2]);
      uv.push(uv[v * 2], uv[v * 2 + 1]);
      uv1.push(uv1[v * 2], uv1[v * 2 + 1]);
    });
    for (let k = 0; k < edge.length; k++) {
      const a = edge[k], b2 = edge[(k + 1) % edge.length], a2 = base + k, b3 = base + ((k + 1) % edge.length);
      idx.push(a, b2, a2, b2, b3, a2);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('uv1', new THREE.Float32BufferAttribute(uv1, 2));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setIndex(idx);
    // alphaTest below the class alphas (>= 0.5) of the map tiles: only the outside (0) is cut
    const mat = new THREE.MeshLambertMaterial({ alphaTest: 0.3, side: THREE.DoubleSide });
    mat.onBeforeCompile = groundShader;
    const m = new THREE.Mesh(g, mat);
    m.receiveShadow = true;
    m.userData = { z, x, y, src: null };
    return m;
  }
  function request(mode, z, x, y, d) {
    const k = mode + '|' + key(z, x, y);
    const e = textures.get(k);
    if (e) { e.used = performance.now(); return; }
    textures.set(k, { tex: null, ok: false, failed: false, used: performance.now() });
    pending.push({ k, mode, z, x, y, d });
  }
  function pump() {
    pending.sort((a, b) => a.d - b.d);
    while (inFlight < MAX_TILE_LOADS && pending.length) {
      const job = pending.shift();
      const entry = textures.get(job.k);
      if (!entry || entry.ok) continue;
      inFlight++;
      loader.load(url(job.mode, job.z, job.x, job.y), (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        entry.tex = tex;
        entry.ok = true;
        inFlight--;
        invalidate();
        pump();
      }, undefined, () => {
        // a failed image (e.g. a busy WMS) can be asked for again a little later
        entry.failed = true;
        inFlight--;
        setTimeout(() => { if (textures.get(job.k) === entry) textures.delete(job.k); invalidate(); }, 8000);
        pump();
      });
    }
  }
  function textureFor(mode, z, x, y) {
    // own texture, or the nearest loaded ancestor's with a uv window
    for (let zz = z; zz >= 0; zz--) {
      const k = 2 ** (z - zz), ax = Math.floor(x / k), ay = Math.floor(y / k);
      const e = textures.get(mode + '|' + key(zz, ax, ay));
      if (e && e.ok) { e.used = performance.now(); return { e, src: mode + '|' + key(zz, ax, ay), k, rx: x - ax * k, ry: y - ay * k }; }
    }
    return null;
  }
  const layer = {
    group,
    mode: 'mapa',
    setMode(mode) {
      if (mode === this.mode) return;
      this.mode = mode;
      pending = [];
      for (const m of meshes.values()) m.userData.src = null;
      for (const t of T.list) { const [z, rest] = t.split('/'); if (+z <= 1) { const [x, y] = rest.split('_').map(Number); request(mode, +z, x, y, -1); } }
      invalidate();
    },
    update() {
      if (!group.visible) return;
      const cam = camera.position, mode = this.mode;
      const factor = TILE_LOD * (innerHeight / 900) * Math.min(1.5, renderer.getPixelRatio());
      const leaves = [];
      const visit = (z, x, y) => {
        const b = bounds(z, x, y);
        const cx = Math.max(b.xa, Math.min(b.xb, cam.x)), cz = Math.max(b.za, Math.min(b.zb, cam.z));
        const d = Math.hypot(cam.x - cx, cam.z - cz, cam.y - heightAt(cx, cz));
        if (z < T.maxZ && d < b.S * factor) {
          let any = false;
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) any ||= exists.has(key(z + 1, 2 * x + dx, 2 * y + dy));
          // all four quarters, also those without an image of their own (the finest level is only made in town,
          // and a level can stop anywhere): they show a window of the nearest ancestor instead of leaving a hole
          if (any) { for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) visit(z + 1, 2 * x + dx, 2 * y + dy); return; }
        }
        leaves.push({ z, x, y, d });
      };
      for (const t of T.list) if (t.startsWith('0/')) { const [x, y] = t.slice(2).split('_').map(Number); visit(0, x, y); }
      const keep = new Set();
      for (const { z, x, y, d } of leaves) {
        const k = key(z, x, y);
        keep.add(k);
        let m = meshes.get(k);
        if (!m) { m = makeMesh(z, x, y); meshes.set(k, m); }
        if (!m.parent) group.add(m);
        if (exists.has(k) || mode === 'foto') request(mode, z, x, y, d); // the photo exists everywhere
        const t = textureFor(mode, z, x, y);
        if (!t) { m.visible = false; continue; }
        m.visible = true;
        const src = t.src + '@' + t.k + ':' + t.rx + ',' + t.ry;
        if (m.userData.src !== src) {
          const old = m.material.map;
          let tex = t.e.tex;
          if (t.k > 1) { // a window of the ancestor's image (the clone shares the uploaded image)
            tex = t.e.tex.clone();
            tex.repeat.set(1 / t.k, 1 / t.k);
            tex.offset.set(t.rx / t.k, 1 - (t.ry + 1) / t.k);
            tex.userData.window = true;
          }
          if (old && old !== tex && old.userData.window) old.dispose();
          m.material.map = tex;
          m.material.alphaMap = mode === 'foto' ? maskTex : null;
          m.material.defines = mode === 'foto' ? {} : { GROUND_DETAIL: '' };
          m.material.needsUpdate = true;
          m.userData.src = src;
        }
      }
      for (const [k, m] of meshes) if (!keep.has(k) && m.parent) group.remove(m);
      // forget meshes and images not used for a while
      if (meshes.size > 900) {
        for (const [k, m] of meshes) {
          if (keep.has(k)) continue;
          m.geometry.dispose();
          if (m.material.map?.userData.window) m.material.map.dispose();
          m.material.dispose();
          meshes.delete(k);
        }
      }
      if (textures.size > 500) {
        const now = performance.now();
        // the coarse levels stay: they are the fallback of every tile still loading
        for (const [k, e] of textures) if (e.ok && now - e.used > 30000 && +k.split('|')[1].split('/')[0] > 2) { e.tex.dispose(); textures.delete(k); }
      }
      pump();
    },
  };
  // the coarse levels first, so there is always something to show
  for (const t of T.list) { const [z, rest] = t.split('/'); if (+z <= 2) { const [x, y] = rest.split('_').map(Number); request('mapa', +z, x, y, -1); } }
  pump();
  tileLayer = layer;
}

// ---------- kerbs (scripts/kerbs.mjs) ----------
// A granite kerb stone along every edge between the carriageway and the pavement: a 15 cm face towards the road,
// a flat top and a bevel down to the pavement. The lines follow the same smoothed edge as the ground tiles.
// Runs come with the road on their left. Hidden from far away and in the photo view.
const KERB_MAX_DIST = 1600;
let kerbMesh;
async function loadKerbs() {
  const buf = await fetch(DATA + 'kerbs.bin').then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
  if (!buf) return;
  const u32 = new Uint32Array(buf);
  const count = u32[0];
  let off = 4;
  const pos = [], nrm = [];
  const H = 0.14, TOP = 0.16, BEVEL = 0.32, FOOT = -0.04;
  const quad = (A, B, C, D, n) => { pos.push(...A, ...B, ...C, ...A, ...C, ...D); for (let k = 0; k < 6; k++) nrm.push(...n); };
  for (let r = 0; r < count; r++) {
    const n = new Uint32Array(buf, off, 1)[0];
    off += 4;
    const pts = new Int16Array(buf, off, n * 2);
    off += n * 4 + ((n * 4) % 4 ? 4 - ((n * 4) % 4) : 0);
    for (let i = 1; i < n; i++) {
      const ae = pts[i * 2 - 2] / 10, an = pts[i * 2 - 1] / 10, be = pts[i * 2] / 10, bn = pts[i * 2 + 1] / 10;
      const de = be - ae, dn = bn - an, len = Math.hypot(de, dn);
      if (len < 0.02) continue;
      // road on the left: left normal (-dn, de); the pavement is on the right
      const re = dn / len, rn = -de / len;
      const ha = heightAt(ae, -an), hb = heightAt(be, -bn);
      const P = (e, nn, h) => [e, h, -nn];
      const a0 = P(ae, an, ha + FOOT), b0 = P(be, bn, hb + FOOT), a1 = P(ae, an, ha + H), b1 = P(be, bn, hb + H);
      const a2 = P(ae + re * TOP, an + rn * TOP, ha + H), b2 = P(be + re * TOP, bn + rn * TOP, hb + H);
      const a3 = P(ae + re * BEVEL, an + rn * BEVEL, ha + 0.01), b3 = P(be + re * BEVEL, bn + rn * BEVEL, hb + 0.01);
      quad(a0, b0, b1, a1, [-re, 0, rn]); // face to the road
      quad(a1, b1, b2, a2, [0, 1, 0]); // top
      const bev = new THREE.Vector3(re * H, BEVEL - TOP, -rn * H).normalize();
      quad(a2, b2, b3, a3, [bev.x, bev.y, bev.z]); // bevel to the pavement
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  kerbMesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: '#d6d0c4', side: THREE.DoubleSide }));
  kerbMesh.castShadow = true;
  kerbMesh.receiveShadow = true;
  scene.add(kerbMesh);
  invalidate(true);
}

// ---------- railway track and bridges ----------
// rails.bin: per track axis, points every metre [x, y, bridge, t] (x, y in dm; on a bridge, its index in
// bridges.json + 1 and the fraction along the deck x 10000).
// Each track is a ballast bed in 3D (a trapezoid 4.2 m at the foot, 2.9 m on top, 0.32 m high) with concrete
// sleepers every 0.6 m drawn on its top by the shader, and two steel rails at Iberian gauge on the sleepers.
let railMesh;
const BALLAST_TOP = 0.32;
function trackFrame(pts, n, zOf, stride = 3) {
  // centre points in scene coordinates and the horizontal normal (to the left) at each point, mitred
  const P = [], Nn = [];
  for (let i = 0; i < n; i++) {
    const x = pts[i * stride] / 10, y = pts[i * stride + 1] / 10;
    P.push([x, zOf(i, x, y), -y]);
  }
  for (let i = 0; i < n; i++) {
    const a = P[Math.max(0, i - 1)], b = P[Math.min(n - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[2] - a[2], l = Math.hypot(dx, dz) || 1;
    Nn.push([dz / l, -dx / l]); // left of the direction of travel, in (x, z)
  }
  return { P, Nn };
}
function ballastShader(shader) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nattribute vec2 aUV;\nvarying vec2 vUV;\nvarying vec3 vWB;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvUV = aUV;\nvWB = (modelMatrix * vec4(transformed, 1.0)).xyz;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>
varying vec2 vUV;
varying vec3 vWB;
float rHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }`)
    .replace('#include <map_fragment>', `#include <map_fragment>
  {
    float fu = fwidth(vUV.x), k = 1.0 - smoothstep(0.08, 0.3, fu);
    float stone = 0.82 + 0.30 * rHash(floor(vWB.xz * 14.0)) * (1.0 - smoothstep(0.03, 0.12, fu));
    vec3 gravel = vec3(0.47, 0.45, 0.42) * stone;
    float m = mod(vUV.x, 0.6);
    float sl = smoothstep(0.0, fu + 0.01, m) * (1.0 - smoothstep(0.24, 0.24 + fu + 0.01, m)) * (1.0 - smoothstep(1.28, 1.32, abs(vUV.y)));
    vec3 conc = vec3(0.66, 0.64, 0.60);
    diffuseColor.rgb = mix(gravel, mix(gravel, conc, 0.4), 1.0 - k); // far away: the average
    diffuseColor.rgb = mix(diffuseColor.rgb, conc, sl * k);
  }`);
}
async function loadRails() {
  await bridgesReady;
  const buf = await fetch(DATA + 'rails.bin').then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
  if (!buf) return;
  const count = new Uint32Array(buf, 0, 1)[0];
  let off = 4;
  const bed = [], bedUV = [], side = [], rail = [];
  const tri = (arr, ...v) => { for (const p of v) arr.push(...p); };
  for (let r = 0; r < count; r++) {
    const n = new Uint32Array(buf, off, 1)[0];
    off += 4;
    const pts = new Int16Array(buf, off, n * 4);
    off += n * 8;
    const { P, Nn } = trackFrame(pts, n, (i, x, y) => (pts[i * 4 + 2] > 0 ? deckZ(pts[i * 4 + 2] - 1, pts[i * 4 + 3] / 10000) : heightAt(x, -y)), 4);
    const at = (i, o, h) => [P[i][0] + Nn[i][0] * o, P[i][1] + h, P[i][2] + Nn[i][1] * o];
    let u = 0;
    for (let i = 1; i < n; i++) {
      const du = Math.hypot(P[i][0] - P[i - 1][0], P[i][2] - P[i - 1][2]);
      const a = i - 1, b = i;
      // top of the bed with (along, across) coordinates for the sleepers
      const A0 = at(a, 1.45, BALLAST_TOP), A1 = at(a, -1.45, BALLAST_TOP), B0 = at(b, 1.45, BALLAST_TOP), B1 = at(b, -1.45, BALLAST_TOP);
      tri(bed, A0, A1, B1, A0, B1, B0);
      bedUV.push(u, 1.45, u, -1.45, u + du, -1.45, u, 1.45, u + du, -1.45, u + du, 1.45);
      // the two slopes, a little into the ground
      for (const sgn of [1, -1]) {
        const At = at(a, 1.45 * sgn, BALLAST_TOP), Bt = at(b, 1.45 * sgn, BALLAST_TOP), Af = at(a, 2.1 * sgn, -0.1), Bf = at(b, 2.1 * sgn, -0.1);
        if (sgn > 0) tri(side, Af, At, Bt, Af, Bt, Bf); else tri(side, At, Af, Bf, At, Bf, Bt);
      }
      // rails: head 7 cm wide, from the top of the sleepers up 17 cm
      for (const o of [0.834, -0.834]) {
        const h0 = BALLAST_TOP - 0.02, h1 = BALLAST_TOP + 0.17;
        const AL = at(a, o + 0.036, h0), AR = at(a, o - 0.036, h0), BL = at(b, o + 0.036, h0), BR = at(b, o - 0.036, h0);
        const ALt = at(a, o + 0.036, h1), ARt = at(a, o - 0.036, h1), BLt = at(b, o + 0.036, h1), BRt = at(b, o - 0.036, h1);
        tri(rail, AL, ALt, BLt, AL, BLt, BL, AR, BR, BRt, AR, BRt, ARt, ALt, ARt, BRt, ALt, BRt, BLt);
      }
      u += du;
    }
  }
  if (!bed.length) return;
  const mk = (pos, mat, uv) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    if (uv) g.setAttribute('aUV', new THREE.Float32BufferAttribute(uv, 2));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };
  const bedMat = new THREE.MeshLambertMaterial({ color: '#ffffff' });
  bedMat.onBeforeCompile = ballastShader;
  railMesh = new THREE.Group();
  railMesh.add(mk(bed, bedMat, bedUV), mk(side, new THREE.MeshLambertMaterial({ color: '#77726b' })), mk(rail, new THREE.MeshLambertMaterial({ color: '#9c9890' })));
  scene.add(railMesh);
  invalidate(true);
}

// bridges.json (scripts/bridges.mjs): per bridge its kind, half width, lanes, one way, its two ends and the
// pieces inside the model ([x, y, t x 1000], dm). The deck runs straight between the terrain at its two ends,
// as a slab with parapets on columns (two under wide decks, with a cap beam), white lines on road bridges.
let bridgeGroup, bridgeData = [];
let bridgesReadyResolve;
const bridgesReady = new Promise((r) => { bridgesReadyResolve = r; });
// The deck runs straight from abutment to abutment. A road or foot bridge over a cutting (a motorway, a railway
// in a trench) starts back where the ground begins to drop: from each free end of the OSM bridge we go on along
// the road while the ground still rises (up to 50 m) and put the abutment there, so the deck stays level with
// the roads that reach it instead of climbing out of the cutting. Where it is low it sits on walls down to the
// ground (an embankment); further out, on columns. Railway decks are not extended (the track runs on the
// ground). Decks joined to one another (a viaduct and the ramps that leave it) share one top height.
const MIN_CLEAR = 3.4; // at least this much free under the deck, else it rises a little in the middle
const RAMP = 0.25;
function deckPoints(b) { const pts = []; for (const p of b.ps) for (let i = 0; i < p.length; i += 3) pts.push([p[i] / 10, p[i + 1] / 10, p[i + 2] / 1000]); return pts; }
function prepBridges() {
  bridgeData.forEach((b) => {
    // length of the whole deck (from the fractions of the pieces inside the model)
    let L = 0;
    for (const p of b.ps) {
      const n = p.length / 3;
      let pl = 0;
      for (let i = 1; i < n; i++) pl += Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]) / 10;
      const dt = (p[(n - 1) * 3 + 2] - p[2]) / 1000;
      if (dt > 0.01) L = Math.max(L, pl / dt);
    }
    b.L = L || Math.hypot(b.e[2] - b.e[0], b.e[3] - b.e[1]) / 10;
    b.eA = 0; b.eB = 0; b.extA = []; b.extB = [];
    const pts = deckPoints(b);
    const freeA = !b.j || b.j[0] < 0, freeB = !b.j || b.j[1] < 0;
    const H = (x, y) => heightAt(x, -y);
    // walk outwards from an end while the ground rises
    const walk = (P, Q) => {
      const dx = P[0] - Q[0], dy = P[1] - Q[1], l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l;
      const h0 = H(P[0], P[1]);
      let best = h0, e = 0;
      for (let d = 2; d <= 50; d += 2) {
        const h = H(P[0] + ux * d, P[1] + uy * d);
        if (h > best + 0.02) { best = h; e = d; } else if (h < best - 0.3) break;
      }
      if (best - h0 < 0.4) e = 0;
      const ext = [];
      for (let d = e; d > 0.5; d -= 2) ext.push([P[0] + ux * d, P[1] + uy * d, d]);
      return { e, ext };
    };
    const n = pts.length;
    if (b.k !== 'rail' && n > 1) {
      if (freeA && pts[0][2] <= 0.01) { const r = walk(pts[0], pts[1]); b.eA = r.e; b.extA = r.ext; }
      if (freeB && pts[n - 1][2] >= 0.99) { const r = walk(pts[n - 1], pts[n - 2]); b.eB = r.e; b.extB = r.ext.reverse(); }
    }
    b.Lx = b.eA + b.L + b.eB;
    const A = b.extA[0] || [b.e[0] / 10, b.e[1] / 10], B = b.extB.at(-1) || [b.e[2] / 10, b.e[3] / 10];
    b.hA = H(A[0], A[1]); b.hB = H(B[0], B[1]);
    b.freeA = freeA; b.freeB = freeB;
  });
  // complexes of joined decks: one top, the highest of what they must clear and the mean of their ground ends
  const parent = new Map(), find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  bridgeData.forEach((b, i) => {
    parent.set('d' + i, 'd' + i);
    for (const j of b.j || []) if (j >= 0) { if (!parent.has('j' + j)) parent.set('j' + j, 'j' + j); parent.set(find('d' + i), find('j' + j)); }
  });
  const need = new Map(), grounds = new Map();
  bridgeData.forEach((b, i) => {
    const root = find('d' + i), T = b.k === 'foot' ? 0.6 : 1.2;
    b.root = root;
    const g = grounds.get(root) || [];
    if (b.freeA) g.push(b.hA);
    if (b.freeB) g.push(b.hB);
    grounds.set(root, g);
    if (b.k !== 'rail') for (let k = 0; k < (b.x || []).length; k += 3) need.set(root, Math.max(need.get(root) ?? -Infinity, heightAt(b.x[k] / 10, -b.x[k + 1] / 10) + MIN_CLEAR + T));
  });
  bridgeData.forEach((b) => {
    const g = grounds.get(b.root), mean = g.length ? g.reduce((x, c) => x + c, 0) / g.length : (b.hA + b.hB) / 2;
    b.top = Math.max(need.get(b.root) ?? -Infinity, mean);
    b.zA = b.freeA ? b.hA : b.top;
    b.zB = b.freeB ? b.hB : b.top;
    // a small crest only if the straight deck would not clear what passes under it
    b.crest = 0;
    if (b.k !== 'rail') for (let k = 0; k < (b.x || []).length; k += 3) {
      const u = (b.eA + (b.x[k + 2] / 1000) * b.L) / b.Lx, lin = b.zA + (b.zB - b.zA) * u;
      const T = b.k === 'foot' ? 0.6 : 1.2, want = heightAt(b.x[k] / 10, -b.x[k + 1] / 10) + MIN_CLEAR + T;
      b.crest = Math.max(b.crest, (want - lin) / Math.max(0.35, rampShape(b, u)));
    }
    b.crest = Math.min(b.crest, 6);
  });
  bridgeData.prepared = true;
}
function rampShape(b, u) {
  const s = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  return (b.freeA ? s(u / RAMP) : 1) * (b.freeB ? s((1 - u) / RAMP) : 1);
}
// height of the top of deck i at fraction t of the OSM bridge (t < 0 or > 1 on the extensions)
function deckZ(i, t) {
  if (!bridgeData.prepared) prepBridges();
  const b = bridgeData[i], u = (b.eA + t * b.L) / b.Lx;
  return b.zA + (b.zB - b.zA) * u + b.crest * rampShape(b, u);
}
async function loadBridges() {
  bridgeData = (await fetch(DATA + 'bridges.json').then((r) => (r.ok ? r.json() : [])).catch(() => [])) || [];
  bridgesReadyResolve();
  const TOP = { road: '#4f5257', rail: '#6d6862', foot: '#cbbfae' };
  const tops = { road: [], rail: [], foot: [] }, side = [], under = [], parapet = [], piers = [], paint = [];
  const tri = (arr, ...v) => { for (const p of v) arr.push(...p); };
  const quad = (arr, A, B, C, D) => tri(arr, A, B, C, A, C, D);
  // a vertical box from y0 to y1 centred on (cx, cz), half sizes along (ax) and across (cr) the deck
  const box = (arr, cx, cz, tx, tz, ax, cr, y0, y1) => {
    const nx = -tz, nz = tx; // across
    const C = (a, c, y) => [cx + tx * a + nx * c, y, cz + tz * a + nz * c];
    quad(arr, C(-ax, -cr, y0), C(ax, -cr, y0), C(ax, -cr, y1), C(-ax, -cr, y1));
    quad(arr, C(ax, cr, y0), C(-ax, cr, y0), C(-ax, cr, y1), C(ax, cr, y1));
    quad(arr, C(ax, -cr, y0), C(ax, cr, y0), C(ax, cr, y1), C(ax, -cr, y1));
    quad(arr, C(-ax, cr, y0), C(-ax, -cr, y0), C(-ax, -cr, y1), C(-ax, cr, y1));
    quad(arr, C(-ax, -cr, y0), C(-ax, cr, y0), C(ax, cr, y0), C(ax, -cr, y0));
  };
  bridgeData.forEach((b, bi) => {
    const H = b.h, foot = b.k === 'foot', T = foot ? 0.6 : 1.2, PH = foot ? 1.1 : 0.9, PW = foot ? 0.12 : 0.3;
    const sink = (b.j || []).some((j) => j >= 0) ? Math.max(0, 0.06 - H * 0.005) : 0; // overlapping ramps: the narrower one a little lower
    const e = b.e, full = Math.hypot(e[2] - e[0], e[3] - e[1]) / 10;
    if (!bridgeData.prepared) prepBridges();
    for (const p0 of b.ps) {
      // the extensions back to the abutments: [x, y, t x 1000] like the OSM points
      const ext = (list) => list.flatMap(([x, y, d]) => [Math.round(x * 10), Math.round(y * 10), Math.round((-d / b.L) * 1000)]);
      const extB = (list) => list.flatMap(([x, y, d]) => [Math.round(x * 10), Math.round(y * 10), Math.round((1 + d / b.L) * 1000)]);
      const p = [...(p0[2] <= 10 ? ext(b.extA) : []), ...p0, ...(p0[p0.length - 1] >= 990 ? extB(b.extB) : [])];
      const n = p.length / 3;
      const { P, Nn } = trackFrame(p, n, (i) => deckZ(bi, p[i * 3 + 2] / 1000) - sink);
      const at = (i, o, h) => [P[i][0] + Nn[i][0] * o, P[i][1] + h, P[i][2] + Nn[i][1] * o];
      // length of the whole deck along its axis (for the spacing of the columns): from the fractions
      let pl = 0;
      for (let i = 1; i < n; i++) pl += Math.hypot(P[i][0] - P[i - 1][0], P[i][2] - P[i - 1][2]);
      const dt = (p[(n - 1) * 3 + 2] - p[2]) / 1000, L = dt > 0.01 ? pl / dt : Math.max(full, pl);
      const step = foot ? 18 : 26, nSpans = Math.max(1, Math.round(L / step));
      let u = (p[2] / 1000) * L;
      for (let i = 1; i < n; i++) {
        const a = i - 1, c = i, du = Math.hypot(P[c][0] - P[a][0], P[c][2] - P[a][2]);
        quad(tops[b.k], at(a, H - PW, 0), at(a, -H + PW, 0), at(c, -H + PW, 0), at(c, H - PW, 0));
        // sides: a slab edge, or a wall down to the ground where the deck is less than 4.5 m up
        const foot2 = (i2, o) => { const q = at(i2, o, 0), g = heightAt(q[0], q[2]); return q[1] - g < 4.5 ? g - 0.3 - q[1] + 0 : -T; };
        quad(side, at(a, H, foot2(a, H)), at(a, H, PH), at(c, H, PH), at(c, H, foot2(c, H)));
        quad(side, at(a, -H, PH), at(a, -H, foot2(a, -H)), at(c, -H, foot2(c, -H)), at(c, -H, PH));
        quad(under, at(a, -H, -T), at(a, H, -T), at(c, H, -T), at(c, -H, -T));
        for (const sg of [1, -1]) {
          const oi = (H - PW) * sg;
          quad(parapet, at(a, oi, PH), at(a, oi, 0), at(c, oi, 0), at(c, oi, PH));
          quad(parapet, at(a, H * sg, PH), at(a, oi, PH), at(c, oi, PH), at(c, H * sg, PH));
        }
        // columns at the span joints, where the deck is high enough
        for (let k = 1; k < nSpans; k++) {
          const sk = (k * L) / nSpans;
          if (sk < u || sk >= u + du) continue;
          const t = (sk - u) / du, cx = P[a][0] + (P[c][0] - P[a][0]) * t, cz = P[a][2] + (P[c][2] - P[a][2]) * t;
          const top = P[a][1] + (P[c][1] - P[a][1]) * t - T, g = heightAt(cx, cz) - 0.3;
          if (top - g < 2.5) continue;
          const tx = (P[c][0] - P[a][0]) / (du || 1), tz = (P[c][2] - P[a][2]) / (du || 1);
          const col = foot ? 0.25 : 0.55;
          if (foot || H < 4) box(piers, cx, cz, tx, tz, col, col, g, top);
          else for (const o of [-(H - 1.8), H - 1.8]) box(piers, cx + -tz * o, cz + tx * o, tx, tz, col, col, g, top - 0.9);
          if (!foot) box(piers, cx, cz, tx, tz, 0.7, H - 0.6, top - 0.9, top); // cap beam
        }
        if (b.k === 'road') {
          const cw = H - PW - 0.6, line = (o, s0, s1) => {
            const ta = (s0 - u) / du, tb = (s1 - u) / du;
            const Lp = (t, oo) => { const A = at(a, oo, 0.03), B = at(c, oo, 0.03); return [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t]; };
            quad(paint, Lp(ta, o + 0.075), Lp(ta, o - 0.075), Lp(tb, o - 0.075), Lp(tb, o + 0.075));
          };
          line(cw, u, u + du); line(-cw, u, u + du);
          const offs = [];
          if (b.o) for (let k = 1; k < b.l; k++) offs.push(-cw + (2 * cw * k) / b.l);
          else { offs.push(0); for (let k = 1; k < b.l / 2; k++) { offs.push((2 * cw * k) / b.l); offs.push((-2 * cw * k) / b.l); } }
          for (const o of offs) for (let s0 = Math.ceil(u / 7.5) * 7.5; s0 < u + du; s0 += 7.5) line(o, s0, Math.min(u + du, s0 + 3));
        }
        u += du;
      }
    }
  });
  bridgeGroup = new THREE.Group();
  const mk = (pos, color) => {
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }));
    m.castShadow = true;
    m.receiveShadow = true;
    bridgeGroup.add(m);
  };
  for (const k of Object.keys(tops)) mk(tops[k], TOP[k]);
  mk(side, '#c2bcb1');
  mk(under, '#8f8a82');
  mk(parapet, '#d9d5cd');
  mk(piers, '#bdb7ad');
  mk(paint, '#ecebe5');
  scene.add(bridgeGroup);
  invalidate(true);
}

// ---------- traffic lights (OSM traffic signal nodes, see scripts/streets.mjs) ----------
// signals.json: [x, y (dm), heading (centi-radians, the way the lights face)] per pole: a dark pole with a head
// of three lights on top, on the pavement to the right of the traffic it controls. Shown near the camera.
let signalGroup;
async function loadSignals() {
  const a = await fetch(DATA + 'signals.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  const n = a.length / 3;
  if (!n) return;
  const dark = new THREE.MeshLambertMaterial({ color: '#2e3136' });
  const pole = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.07, 0.08, 3.4, 6).translate(0, 1.7, 0), dark, n);
  const head = new THREE.InstancedMesh(new THREE.BoxGeometry(0.34, 0.95, 0.22).translate(0, 3.05, 0), dark, n);
  const lights = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.09, 0.09, 0.04, 10).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#ffffff' }), n * 3);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), one = new THREE.Vector3(1, 1, 1);
  const cols = ['#d8392b', '#e0a32e', '#2fae5a'].map((c) => new THREE.Color(c));
  const dim = [1, 0.35, 0.35]; // red on, the others dim
  for (let i = 0; i < n; i++) {
    const x = a[i * 3] / 10, y = a[i * 3 + 1] / 10, h = a[i * 3 + 2] / 100;
    const fx = Math.cos(h), fy = Math.sin(h), rot = Math.atan2(fx, -fy); // local +z faces the traffic
    const g = heightAt(x, -y);
    q.setFromAxisAngle(up, rot);
    m.compose(new THREE.Vector3(x, g, -y), q, one);
    pole.setMatrixAt(i, m);
    head.setMatrixAt(i, m);
    for (let k = 0; k < 3; k++) {
      const off = new THREE.Vector3(0, 3.35 - k * 0.3, 0.12).applyQuaternion(q);
      m.compose(new THREE.Vector3(x + off.x, g + off.y, -y + off.z), q, one);
      lights.setMatrixAt(i * 3 + k, m);
      lights.setColorAt(i * 3 + k, cols[k].clone().multiplyScalar(dim[k]));
    }
  }
  signalGroup = new THREE.Group();
  for (const im of [pole, head, lights]) { im.castShadow = im !== lights; im.computeBoundingSphere(); signalGroup.add(im); }
  scene.add(signalGroup);
  invalidate(true);
}

// ---------- public transport lines (Xarxa, scripts/transit.mjs) ----------
// xarxa.json: per line its id, short and long name, colour, mode and pieces [x, y, ...] (dm). Each line is a tube
// in its colour floating a few metres over the street; lines sharing a street are already side by side.
let transitGroup;
const TRANSIT_UP = 4.5, TRANSIT_R = 0.42;
async function loadTransit() {
  const list = await fetch(DATA + 'xarxa.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  if (!list.length) { $('transit').closest('label').hidden = true; return; }
  transitGroup = new THREE.Group();
  for (const line of list) {
    const col = new THREE.Color(line.c);
    const mat = new THREE.MeshLambertMaterial({ color: col, emissive: col.clone().multiplyScalar(0.25) });
    for (const p of line.p) {
      const pts = [];
      for (let i = 0; i < p.length; i += 2) { const x = p[i] / 10, z = -p[i + 1] / 10; pts.push(new THREE.Vector3(x, heightAt(x, z) + TRANSIT_UP + (line.m === 'rail' ? 1 : 0), z)); }
      if (pts.length < 2) continue;
      const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
      const len = curve.getLength();
      const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, Math.max(4, Math.round(len / 1.5)), TRANSIT_R, 8, false), mat);
      mesh.castShadow = true;
      mesh.userData.line = line;
      transitGroup.add(mesh);
      // round ends
      for (const end of [pts[0], pts.at(-1)]) {
        const cap = new THREE.Mesh(new THREE.SphereGeometry(TRANSIT_R, 10, 8), mat);
        cap.position.copy(end);
        cap.userData.line = line;
        transitGroup.add(cap);
      }
    }
  }
  transitGroup.visible = state.transit;
  scene.add(transitGroup);
  $('transit-count').textContent = list.length;
  invalidate(true);
}
function setTransit(on) {
  state.transit = on;
  $('transit').checked = on;
  if (transitGroup) transitGroup.visible = on;
  invalidate(true);
}
function showLineCard(line) {
  const card = $('card');
  const mode = line.m === 'rail' ? 'Tren' : 'Autobús';
  card.innerHTML = `
    <button class="close" aria-label="Tanca">×</button>
    <h3><span class="line-badge" style="background:${line.c}">${line.n}</span></h3>
    <p class="kind">${mode}</p>
    <p>${line.l || ''}</p>
    <a class="ext" href="https://xarxa.deiyx.cat/#linia=${encodeURIComponent(line.id)}" target="_blank" rel="noopener">Veure-la a Xarxa ↗</a>`;
  card.hidden = false;
  card.querySelector('.close').onclick = () => { card.hidden = true; };
}

// ---------- places and bus stops (scripts/places.mjs) ----------
// places.json: [{ n, c (category), s (sources), x, y, h (dm; h = height of the pin over the ground), wd }];
// stops.json: [{ n, x, y, l: [[line, colour, id]] }]. Each place is a pin of the colour of its category with an
// icon, the same size on screen at any distance, on a thin stem down to the ground; bus stops are smaller
// round pins, shown near the camera.
const PLACE_CATS = {
  admin: ['#3b5bdb', '🏛️', 'Administració'], seguretat: ['#1c3d7a', '🚓', 'Seguretat'], salut: ['#d6336c', '✚', 'Salut'],
  educacio: ['#e8890c', '🎓', 'Educació'], cultura: ['#9c36b5', '🎭', 'Cultura'], esport: ['#2b8a3e', '⚽', 'Esport'],
  comerc: ['#e8590c', '🛒', 'Comerç'], patrimoni: ['#8d5524', '🏰', 'Patrimoni'], transport: ['#1098ad', '🚆', 'Transport'],
  infra: ['#495057', '⚙️', 'Infraestructures'], industria: ['#5f3dc4', '🏭', 'Polígon industrial'], parc: ['#37b24d', '🌳', 'Parc'],
};
let placeGroup, stopGroup;
const PIN_SIZE = 0.075, STOP_SIZE = 0.045, STOPS_MAX_DIST = 1500; // pin height, fraction of the screen height
// A pin is a drop of tinted glass (a lathe: a ball on a cone, tip down), clear-coated and reflecting a soft room
// environment, with the icon of its category floating inside. Pins keep the same size on screen at any distance
// (scaled every frame, see scalePins).
let pinEnv;
function pinGeometry() {
  const pts = [new THREE.Vector2(0, 0)], c = 1.6, r = 1, a0 = -Math.asin(r / c); // tangent from the tip
  for (let k = 0; k <= 16; k++) {
    const a = a0 + ((Math.PI / 2 - a0) * k) / 16;
    pts.push(new THREE.Vector2(Math.cos(a) * r, c + Math.sin(a) * r));
  }
  pts.push(new THREE.Vector2(0, c + r));
  return new THREE.LatheGeometry(pts, 28);
}
function glassMaterial(color) {
  if (!pinEnv) {
    const pm = new THREE.PMREMGenerator(renderer);
    pinEnv = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    pm.dispose();
  }
  const col = new THREE.Color(color);
  return new THREE.MeshPhysicalMaterial({
    color: col, emissive: col.clone().multiplyScalar(0.4), roughness: 0.06, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.04,
    envMap: pinEnv, envMapIntensity: 1.6, transparent: true, opacity: 0.78, depthWrite: false, side: THREE.FrontSide,
  });
}
function iconTexture(glyph) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = '84px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
  g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = 6;
  g.fillStyle = '#ffffff';
  g.fillText(glyph, 64, 70);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const pins = []; // { obj (group of glass + icon), size (fraction of the screen height) }
function makePin(material, iconMat, x, y, z, size, data) {
  const pin = new THREE.Group();
  pin.position.set(x, y, z);
  const glass = new THREE.Mesh(PIN_GEO || (PIN_GEO = pinGeometry()), material);
  glass.renderOrder = 3;
  const icon = new THREE.Sprite(iconMat);
  icon.position.set(0, 1.6, 0);
  icon.scale.set(1.35, 1.35, 1);
  icon.renderOrder = 4;
  glass.userData = data; icon.userData = data;
  pin.add(glass, icon);
  pins.push({ obj: pin, size });
  return pin;
}
let PIN_GEO;
function scalePins() {
  const k = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / 2.6; // pin height 2.6 units
  for (const p of pins) {
    if (!p.obj.parent || !p.obj.parent.visible) continue;
    const d = camera.position.distanceTo(p.obj.position);
    p.obj.scale.setScalar(Math.max(0.4, d * k * p.size));
  }
}
async function loadPlaces() {
  const [places, stops] = await Promise.all(['places.json', 'stops.json'].map((f) => fetch(DATA + f).then((r) => (r.ok ? r.json() : [])).catch(() => [])));
  const mats = {}, icons = {};
  const stem = [], stemCol = [];
  placeGroup = new THREE.Group();
  for (const p of places) {
    const [color, glyph] = PLACE_CATS[p.c] || PLACE_CATS.infra;
    mats[p.c] = mats[p.c] || glassMaterial(color);
    icons[p.c] = icons[p.c] || new THREE.SpriteMaterial({ map: iconTexture(glyph), depthWrite: false });
    const x = p.x / 10, z = -p.y / 10, g = heightAt(x, z), y = g + p.h / 10;
    placeGroup.add(makePin(mats[p.c], icons[p.c], x, y, z, PIN_SIZE, { place: p }));
    const col = new THREE.Color(color);
    stem.push(x, g, z, x, y, z);
    stemCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.Float32BufferAttribute(stem, 3));
  sg.setAttribute('color', new THREE.Float32BufferAttribute(stemCol, 3));
  placeGroup.add(new THREE.LineSegments(sg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.7 })));
  placeGroup.visible = state.places;
  scene.add(placeGroup);
  // bus stops
  stopGroup = new THREE.Group();
  const stopMat = glassMaterial('#d92d20'), stopIcon = new THREE.SpriteMaterial({ map: iconTexture('🚌'), depthWrite: false });
  const st = [];
  for (const p of stops) {
    const x = p.x / 10, z = -p.y / 10, g = heightAt(x, z), y = g + 3.2;
    stopGroup.add(makePin(stopMat, stopIcon, x, y, z, STOP_SIZE, { stop: p }));
    st.push(x, g, z, x, y, z);
  }
  const sg2 = new THREE.BufferGeometry();
  sg2.setAttribute('position', new THREE.Float32BufferAttribute(st, 3));
  stopGroup.add(new THREE.LineSegments(sg2, new THREE.LineBasicMaterial({ color: '#d92d20', transparent: true, opacity: 0.6 })));
  stopGroup.visible = state.stops;
  scene.add(stopGroup);
  $('places-count').textContent = places.length;
  $('stops-count').textContent = stops.length;
  scalePins();
  invalidate(true);
}
function setPlaces(on) { state.places = on; $('places').checked = on; if (placeGroup) placeGroup.visible = on; invalidate(true); }
function setStops(on) { state.stops = on; $('stops').checked = on; invalidate(true); }
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function showPlaceCard(p) {
  const [color, glyph, label] = PLACE_CATS[p.c] || PLACE_CATS.infra;
  const card = $('card');
  card.innerHTML = `
    <button class="close" aria-label="Tanca">×</button>
    <h3>${esc(p.n)}</h3>
    <p class="kind"><span class="cat-dot" style="background:${color}">${glyph}</span> ${label}</p>
    <p class="src">Fonts: ${p.s.map(esc).join(' · ')}</p>
    ${p.wd ? `<a class="ext" href="https://www.wikidata.org/wiki/${p.wd}" target="_blank" rel="noopener">Wikidata ↗</a>` : ''}`;
  card.hidden = false;
  card.querySelector('.close').onclick = () => { card.hidden = true; };
}
function showStopCard(p) {
  const card = $('card');
  card.innerHTML = `
    <button class="close" aria-label="Tanca">×</button>
    <h3>${esc(p.n)}</h3>
    <p class="kind">Parada d'autobús</p>
    <p class="lines">${p.l.map(([n, c, id]) => `<a class="line-badge" style="background:${c}" href="https://xarxa.deiyx.cat/#linia=${encodeURIComponent(id)}" target="_blank" rel="noopener">${esc(n)}</a>`).join(' ')}</p>
    <p class="src">Línies i parades: Xarxa (ATM)</p>`;
  card.hidden = false;
  card.querySelector('.close').onclick = () => { card.hidden = true; };
}

// ---------- trees (LiDAR canopy + infrared orthophoto, see scripts/lidar.mjs) ----------
// trees.bin: Float32 [x, y (m, E/N from the origin), ground z, height, crown radius] per tree
function buildTrees() {
  const n = treeData.length / 5;
  if (!n) return;
  const crownGeo = new THREE.IcosahedronGeometry(1, 0);
  const trunkGeo = new THREE.CylinderGeometry(0.5, 0.7, 1, 5, 1, true).translate(0, 0.5, 0);
  const crownMat = new THREE.MeshLambertMaterial({ flatShading: true });
  const trunkMat = new THREE.MeshLambertMaterial({ color: '#7a6450' });
  const crowns = new THREE.InstancedMesh(crownGeo, crownMat, n);
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, n);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), c = new THREE.Color();
  const greens = ['#5f8f3e', '#6f9a45', '#4f7f3a', '#7ea24c', '#58863f'].map((h) => new THREE.Color(h));
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < n; i++) {
    const x = treeData[i * 5], y = treeData[i * 5 + 1], z = treeData[i * 5 + 2], h = treeData[i * 5 + 3], r = treeData[i * 5 + 4];
    const crownH = Math.min(h * 0.75, r * 2.4), cy = z + h - crownH / 2;
    const rnd = Math.sin(i * 12.9898) * 43758.5453 % 1;
    q.setFromAxisAngle(up, rnd * Math.PI * 2);
    m.compose(p.set(x, cy, -y), q, s.set(r, crownH / 2, r));
    crowns.setMatrixAt(i, m);
    c.copy(greens[Math.floor(Math.abs(rnd) * greens.length)]).multiplyScalar(h > 12 ? 0.85 : 1);
    crowns.setColorAt(i, c);
    const tw = Math.max(0.18, Math.min(0.5, h / 40));
    m.compose(p.set(x, z - 0.5, -y), q, s.set(tw, h - crownH + 1, tw));
    trunks.setMatrixAt(i, m);
  }
  for (const im of [crowns, trunks]) { im.castShadow = true; im.receiveShadow = true; im.computeBoundingSphere(); }
  treeGroup = new THREE.Group();
  treeGroup.add(crowns, trunks);
  treeGroup.visible = state.trees;
  scene.add(treeGroup);
  $('trees-count').textContent = new Intl.NumberFormat('ca').format(n);
}
function setTrees(on) {
  state.trees = on;
  $('trees').checked = on;
  if (treeGroup) treeGroup.visible = on;
  invalidate(true);
}

const hex = (c) => new THREE.Color(c);
// realistic colours by use (Cadastre) and a per-building random pick: [walls, pitched roof, flat roof]
const REAL = {
  home: [['#e9dcc6', '#efe6d6', '#e2cfb0', '#f2ede4', '#dccbb1', '#e8d5bd', '#d8c3a6', '#ead9c0'], ['#b5583a', '#a9512f', '#bf633f', '#9f4a2c', '#b96a48'], ['#bba892', '#c4b49e', '#ad9d88', '#b9ab98']],
  industry: [['#c9ccd0', '#b8bec6', '#d6d7d8', '#aeb6bf', '#c2c6c2'], ['#b6bcc3', '#a4acb5', '#c7ccd1', '#9eaab6'], ['#bfc3c6', '#aeb4b9', '#c9cbcb']],
  shop: [['#dcdad5', '#cfd3d6', '#e3ddd2'], ['#b5583a', '#aab0b6'], ['#c2c3c1', '#b7b9b8']],
  public: [['#e4d8c4', '#dccdb5', '#e8e0d0'], ['#b5583a', '#a9512f'], ['#bdae98', '#c6b9a5']],
  farm: [['#d8c7a8', '#cdb994'], ['#a9512f', '#b5583a'], ['#b9a58c']],
};
const REAL_BY_USE = ['home', 'farm', 'industry', 'shop', 'shop', 'public'];
const realColors = Object.fromEntries(Object.entries(REAL).map(([k, v]) => [k, v.map((list) => list.map(hex))]));
const seedOf = (bi) => { const x = Math.sin(bi * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
function partColor(pi) {
  const p = bdata.p[pi], b = bdata.b[p[0]];
  switch (state.mode) {
    case 'any': return b[2] ? AGE.find((a) => b[2] <= a.to).c : UNKNOWN;
    case 'alcada': return p[1] > 0 ? FLOORS.find((a) => p[1] <= a.to).c : UNKNOWN;
    case 'potencial': {
      if (p[4] < 0 || p[1] <= 0) return UNKNOWN;
      return POTENTIAL.find((a) => a.test(p[4] - p[1])).c;
    }
    case 'real': return null; // per vertex, see paintBuildings
    default: return b[1] >= 0 ? USE_COLORS[b[1]] : UNKNOWN;
  }
}
function paintBuildings() {
  const col = buildingMesh.geometry.attributes.color;
  const cache = new Map();
  const sel = new THREE.Color('#ffd23f');
  const shadeA = buildingMesh.geometry.attributes.aShade;
  buildingMat.userData.uReal.value = state.mode === 'real' ? 1 : 0;
  for (let pi = 0; pi < bdata.p.length; pi++) {
    const isSel = state.selected >= 0 && bdata.p[pi][0] === state.selected;
    let c;
    if (isSel) c = sel;
    else if (state.mode === 'real') {
      const bi = bdata.p[pi][0], use = bdata.b[bi][1], sd = seedOf(bi);
      const set = realColors[REAL_BY_USE[use] || 'home'];
      const pick = (list, k) => list[Math.floor(((sd * (k + 1) * 7.31) % 1) * list.length)];
      const wall = pick(set[0], 0), pitched = pick(set[1], 1), flat = pick(set[2], 2);
      for (let v = partStart[pi]; v < partStart[pi + 1]; v++) {
        const sh = shadeA.getX(v), cc = sh > 0.95 ? wall : sh > 0.85 ? flat : pitched;
        col.setXYZ(v, cc.r, cc.g, cc.b);
      }
      continue;
    } else {
      const h = partColor(pi);
      c = cache.get(h) || cache.set(h, hex(h)).get(h); // THREE.Color converts hex (sRGB) to linear
    }
    for (let v = partStart[pi]; v < partStart[pi + 1]; v++) col.setXYZ(v, c.r, c.g, c.b);
  }
  col.needsUpdate = true;
  invalidate();
}

// ---------- legend ----------
function renderLegend() {
  if (state.mode === 'real') {
    $('legend').innerHTML = '';
    $('mode-hint').textContent = MODES.real.hint;
    return;
  }
  const counts = new Map();
  for (let pi = 0; pi < bdata.p.length; pi++) {
    const p = bdata.p[pi];
    if (state.mode === 'us' && bdata.p[pi - 1]?.[0] === p[0]) continue; // one per building
    const c = partColor(pi);
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const rows = {
    us: meta.uses.map((l, i) => ({ c: USE_COLORS[i], l })),
    any: AGE, alcada: FLOORS, potencial: POTENTIAL,
  }[state.mode];
  const fmt = new Intl.NumberFormat('ca');
  $('legend').innerHTML = rows.map((r) => `<li><i style="background:${r.c}"></i><span>${r.l}</span><b>${fmt.format(counts.get(r.c) || 0)}</b></li>`).join('')
    + (counts.get(UNKNOWN) ? `<li><i style="background:${UNKNOWN}"></i><span>Sense dada</span><b>${fmt.format(counts.get(UNKNOWN))}</b></li>` : '');
  $('mode-hint').textContent = MODES[state.mode].hint + (state.mode === 'us' ? '' : ' Comptat per parts d\'edifici.');
}

// ---------- building card ----------
const USE_ICON = ['Habitatge', 'Agrari', 'Industrial', 'Oficines', 'Comercial', 'Servei públic'];
function showCard(bi) {
  const card = $('card');
  if (bi < 0) { card.hidden = true; return; }
  const b = bdata.b[bi];
  const parts = bdata.p.filter((p) => p[0] === bi);
  const maxF = Math.max(...parts.map((p) => p[1]));
  const allowed = Math.max(...parts.map((p) => p[4]));
  const zone = b[5] >= 0 ? meta.zones[b[5]] : null;
  const fmt = new Intl.NumberFormat('ca');
  const ref = b[0];
  const ROOF_NAMES = ['plana', 'a dues aigües', 'a una vessant'];
  let top = null;
  for (const p of parts) if (p[6] && (!top || p[6][1] - p[3] > top.h * 10)) top = { h: (p[6][1] - p[3]) / 10, t: p[6][0] };
  const rows = [
    ['Any de construcció', b[2] ? b[2] : '—'],
    ['Plantes', maxF > 0 ? maxF : '—'],
    ['Alçada (LiDAR 2022)', top ? fmt.format(Math.round(top.h * 10) / 10) + ' m' : '—'],
    ['Coberta', top ? ROOF_NAMES[top.t] : '—'],
    ['Plantes permeses', allowed > 0 ? allowed : '—'],
    ['Habitatges', b[3] ? fmt.format(b[3]) : '—'],
    ['Superfície construïda', b[4] ? fmt.format(b[4]) + ' m²' : '—'],
  ];
  card.innerHTML = `
    <button class="close" aria-label="Tanca">×</button>
    <h3>${b[1] >= 0 ? USE_ICON[b[1]] : 'Edifici'}${b[2] ? ' · ' + b[2] : ''}</h3>
    <p class="kind">Ref. cadastral ${ref}</p>
    <img alt="Façana segons el Cadastre" loading="lazy" src="https://ovc.catastro.meh.es/OVCServWeb/OVCWcfLibres/OVCFotoFachada.svc/RecuperarFotoFachadaGet?ReferenciaCatastral=${encodeURIComponent(ref)}">
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    ${zone ? `<div class="zone"><i style="background:${zone.color}"></i><div>${zone.desc || zone.pgm}<small>Clau ${zone.clau}${zone.key && zone.key !== zone.clau ? ' · PGM ' + zone.key : ''}</small></div></div>` : ''}
    <a class="ext" href="https://www1.sedecatastro.gob.es/CYCBienInmueble/OVCListaBienes.aspx?rc1=${ref.slice(0, 7)}&rc2=${ref.slice(7, 14)}" target="_blank" rel="noopener">Fitxa al Cadastre ↗</a>`;
  card.hidden = false;
  card.querySelector('.close').onclick = () => select(-1);
  card.querySelector('img').onerror = (e) => e.target.remove();
}
function select(bi) {
  state.selected = bi;
  paintBuildings();
  showCard(bi);
}

function setupPicking() {
  const ray = new THREE.Raycaster();
  const ptr = new THREE.Vector2();
  let down = null, active = 0, multi = false;
  const el = renderer.domElement;
  el.addEventListener('pointerdown', (e) => {
    active++;
    if (active > 1) multi = true; // a pinch or two-finger rotate is never a tap
    else { multi = false; down = [e.clientX, e.clientY, performance.now()]; }
  });
  el.addEventListener('pointercancel', () => { active = Math.max(0, active - 1); multi = true; });
  el.addEventListener('pointerup', (e) => {
    active = Math.max(0, active - 1);
    if (multi || !down || e.button > 0 || performance.now() - down[2] > 500
      || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const pin = [placeGroup && placeGroup.visible ? placeGroup : null, stopGroup && stopGroup.visible ? stopGroup : null].filter(Boolean)
      .flatMap((g) => ray.intersectObjects(g.children.filter((o) => o.isGroup), true)).filter((h) => h.object.userData.place || h.object.userData.stop).sort((a, b) => a.distance - b.distance)[0];
    if (pin) { select(-1); return pin.object.userData.place ? showPlaceCard(pin.object.userData.place) : showStopCard(pin.object.userData.stop); }
    const hit = ray.intersectObject(buildingMesh)[0];
    const tube = transitGroup && transitGroup.visible ? ray.intersectObjects(transitGroup.children, false)[0] : null;
    if (tube && (!hit || tube.distance < hit.distance)) { select(-1); return showLineCard(tube.object.userData.line); }
    if (!hit) return select(-1);
    const v = hit.face.a;
    let lo = 0, hi = partStart.length - 2;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (partStart[mid] <= v) lo = mid; else hi = mid - 1; }
    const bi = bdata.p[lo][0];
    if (bdata.b[bi][2] > state.year) return select(-1); // not built yet at this year
    select(bi);
  });
}

// ---------- UI ----------
function setSeg(id, attr, value) {
  for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset[attr] === value));
}
function setMode(m) {
  state.mode = m;
  setSeg('mode', 'mode', m);
  paintBuildings();
  renderLegend();
  writeHash();
}
function setGround(g) {
  state.ground = g;
  setSeg('ground', 'ground', g);
  // the zoning is painted on the canvas of the single terrain mesh; the map and the photo are tiles
  if (terrainMesh) terrainMesh.visible = g === 'planejament';
  if (tileLayer) { tileLayer.group.visible = g !== 'planejament'; if (g !== 'planejament') tileLayer.setMode(g); }
  drawGround();
  writeHash();
}
function setYear(y) {
  state.year = y;
  buildingMat.userData.uYear.value = y;
  $('year').value = y;
  $('year-out').textContent = y;
  const built = bdata.b.filter((b) => b[2] && b[2] <= y).length;
  const fmt = new Intl.NumberFormat('ca');
  $('year-hint').textContent = `${fmt.format(built)} edificis construïts fins al ${y}`;
  invalidate(true);
}
function writeHash() {
  history.replaceState(null, '', '#' + state.mode + (state.ground !== 'mapa' ? '/' + state.ground : ''));
}
function readHash() {
  const [m, g] = location.hash.slice(1).split('/');
  if (MODES[m]) state.mode = m;
  if (g === 'planejament' || g === 'foto') state.ground = g;
}
function setupUI() {
  $('mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });
  $('ground').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setGround(b.dataset.ground); });
  $('year').addEventListener('input', (e) => { stopPlay(); setYear(+e.target.value); });
  $('play').addEventListener('click', () => (state.playing ? stopPlay() : startPlay()));
  $('trees').addEventListener('change', (e) => setTrees(e.target.checked));
  $('transit').addEventListener('change', (e) => setTransit(e.target.checked));
  $('places').addEventListener('change', (e) => setPlaces(e.target.checked));
  $('stops').addEventListener('change', (e) => setStops(e.target.checked));
}
let playT0 = 0, playFrom = 0;
const PLAY_FROM = 1900, PLAY_SECONDS = 14;
function startPlay() {
  state.playing = true;
  playFrom = state.year >= 2026 ? PLAY_FROM : state.year;
  playT0 = performance.now();
  $('play').innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z"/></svg>';
  $('play').setAttribute('aria-label', 'Atura');
}
function stopPlay() {
  state.playing = false;
  $('play').innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>';
  $('play').setAttribute('aria-label', 'Reprodueix');
}

// ---------- camera ----------
function frameCamera() {
  // centre on the buildings, looking north from the south
  let sx = 0, sy = 0;
  for (const p of bdata.p) { sx += p[5][0][0]; sy += p[5][0][1]; }
  const cx = sx / bdata.p.length / 10, cz = -sy / bdata.p.length / 10;
  const phone = innerWidth < 640;
  const dist = phone ? 3600 : 2600, polar = .78, azim = .25;
  // Put the town in the middle of the part of the screen the panel leaves free: the orbit pivot is shifted
  // towards the camera on phones (bottom sheet) and to the left on desktop (side panel).
  const panel = $('panel').getBoundingClientRect();
  const mPerPx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / innerHeight;
  const fwd = new THREE.Vector3(-Math.sin(azim), 0, -Math.cos(azim)), right = new THREE.Vector3(Math.cos(azim), 0, -Math.sin(azim));
  const shift = phone ? fwd.multiplyScalar(-(innerHeight - panel.top) / 2 * mPerPx / Math.cos(polar))
    : right.multiplyScalar(-(panel.right + 16) / 2 * mPerPx);
  const tx = cx + shift.x, tz = cz + shift.z;
  home = { target: new THREE.Vector3(tx, heightAt(tx, tz), tz), dist, polar, azim };
  controls.target.copy(home.target);
  camera.position.copy(orbitPosition(home.target, home.dist, home.polar, home.azim));
  controls.update();
  sun.target.position.set(0, heightAt(0, 0), 0);
  sun.position.copy(sun.target.position).addScaledVector(SUN_DIR, 2500);
}
let home;
const orbitPosition = (target, dist, polar, azim) => new THREE.Vector3(
  target.x + dist * Math.sin(polar) * Math.sin(azim),
  target.y + dist * Math.cos(polar),
  target.z + dist * Math.sin(polar) * Math.cos(azim));
const orbitOf = () => {
  const o = camera.position.clone().sub(controls.target);
  const dist = o.length();
  return { dist, polar: Math.acos(Math.max(-1, Math.min(1, o.y / dist))), azim: Math.atan2(o.x, o.z) };
};

// ---------- camera animation (buttons) ----------
let anim = null;
function flyTo({ target = controls.target.clone(), dist, polar, azim }, ms = 600) {
  const o = orbitOf();
  // shortest way round
  let a1 = azim ?? o.azim;
  while (a1 - o.azim > Math.PI) a1 -= 2 * Math.PI;
  while (a1 - o.azim < -Math.PI) a1 += 2 * Math.PI;
  anim = {
    t0: performance.now(), ms,
    from: { target: controls.target.clone(), ...o },
    to: {
      target, azim: a1,
      dist: Math.max(controls.minDistance, Math.min(controls.maxDistance, dist ?? o.dist)),
      polar: Math.max(controls.minPolarAngle, Math.min(controls.maxPolarAngle, polar ?? o.polar)),
    },
  };
}
function stepAnim(now) {
  if (!anim) return;
  const k = Math.min(1, (now - anim.t0) / anim.ms), e = k < .5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
  const { from: a, to: b } = anim;
  const lerp = (x, y) => x + (y - x) * e;
  const target = a.target.clone().lerp(b.target, e);
  controls.target.copy(target);
  camera.position.copy(orbitPosition(target, Math.exp(lerp(Math.log(a.dist), Math.log(b.dist))), lerp(a.polar, b.polar), lerp(a.azim, b.azim)));
  if (k >= 1) anim = null;
}
function setupNav() {
  const act = {
    in: () => flyTo({ dist: orbitOf().dist / 1.8 }),
    out: () => flyTo({ dist: orbitOf().dist * 1.8 }),
    left: () => flyTo({ azim: orbitOf().azim - Math.PI / 4 }),
    right: () => flyTo({ azim: orbitOf().azim + Math.PI / 4 }),
    tilt: () => { const p = orbitOf().polar; flyTo({ polar: p > .3 ? 0.02 : .9 }); },
    north: () => flyTo({ azim: 0 }),
    home: () => flyTo(home, 900),
  };
  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-nav]');
    if (b) act[b.dataset.nav]();
  });
  // any direct manipulation cancels a running animation
  renderer.domElement.addEventListener('pointerdown', () => { anim = null; hideHelp(); });
  renderer.domElement.addEventListener('wheel', () => { anim = null; hideHelp(); }, { passive: true });
  const touch = matchMedia('(pointer: coarse)').matches;
  $('help').textContent = touch
    ? 'Un dit per moure · pessiga per fer zoom · gira dos dits per rotar · llisca dos dits amunt o avall per inclinar'
    : 'Arrossega per moure · clic dret o Ctrl + arrossega per girar i inclinar · roda per fer zoom';
  $('help').hidden = false;
  setTimeout(hideHelp, 7000);
  setupTouch();
  setupSheet();
}
function hideHelp() { $('help').classList.add('gone'); }

// ---------- two-finger gestures (phones) ----------
// Like a web map: pinch zooms about the point between the fingers, twisting rotates about it, moving both fingers
// drags the ground with them; sliding both fingers up or down together tilts. The kind of gesture (move or
// tilt) is decided by its first few pixels and kept until the fingers lift.
function setupTouch() {
  const el = renderer.domElement, pts = new Map();
  let prev = null, mode = null, acc = 0;
  const ray = new THREE.Raycaster(), plane = new THREE.Plane(), hit = new THREE.Vector3();
  const ground = (x, y) => {
    const r = el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), camera);
    plane.set(new THREE.Vector3(0, 1, 0), -controls.target.y);
    const p = ray.ray.intersectPlane(plane, hit);
    return p && p.distanceTo(camera.position) < 15000 ? p.clone() : null;
  };
  const read = () => {
    const [a, b] = [...pts.values()];
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(b.x - a.x, b.y - a.y), ang: Math.atan2(b.y - a.y, b.x - a.x), ay: a.y, by: b.y };
  };
  const rotateAbout = (P, da) => {
    const c = Math.cos(da), s = Math.sin(da);
    for (const v of [camera.position, controls.target]) {
      const x = v.x - P.x, z = v.z - P.z;
      v.x = P.x + x * c - z * s;
      v.z = P.z + x * s + z * c;
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { prev = read(); mode = null; acc = 0; anim = null; }
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch' || !pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size !== 2 || !prev) return;
    const now = read();
    const ady = now.ay - prev.ay, bdy = now.by - prev.by;
    if (!mode) {
      // both fingers going the same way vertically, fingers side by side, little pinch: tilt
      acc += Math.abs(ady) + Math.abs(bdy) + Math.abs(now.d - prev.d) * 2 + Math.abs(now.cx - prev.cx);
      if (acc < 10) return;
      // tilt: both fingers going up or down together by similar amounts, mostly vertically, hardly pinching
      const same = ady * bdy > 0 && Math.min(Math.abs(ady), Math.abs(bdy)) > 0.45 * Math.max(Math.abs(ady), Math.abs(bdy));
      const vertical = Math.abs(now.cy - prev.cy) > 1.2 * Math.abs(now.cx - prev.cx);
      const noPinch = Math.abs(now.d - prev.d) < 0.6 * Math.abs(now.cy - prev.cy);
      mode = same && vertical && noPinch ? 'tilt' : 'map';
    }
    if (mode === 'tilt') {
      const o = orbitOf();
      const polar = Math.max(controls.minPolarAngle + 0.001, Math.min(controls.maxPolarAngle, o.polar - (now.cy - prev.cy) * 0.006));
      camera.position.copy(orbitPosition(controls.target, o.dist, polar, o.azim));
    } else {
      // drag: the ground under the old centre goes under the new one
      const P1 = ground(prev.cx, prev.cy), P2 = ground(now.cx, now.cy);
      if (P1 && P2) { const d = P1.sub(P2); d.y = 0; camera.position.add(d); controls.target.add(d); }
      const P = ground(now.cx, now.cy);
      if (P) {
        // pinch: zoom about the centre, within the distance limits
        const dist = camera.position.distanceTo(controls.target);
        const want = Math.max(controls.minDistance, Math.min(controls.maxDistance, dist * (prev.d / Math.max(1, now.d))));
        const f = want / dist;
        if (f !== 1) for (const v of [camera.position, controls.target]) v.sub(P).multiplyScalar(f).add(P);
        // twist: rotate about the centre
        let da = now.ang - prev.ang;
        if (da > Math.PI) da -= 2 * Math.PI;
        if (da < -Math.PI) da += 2 * Math.PI;
        rotateAbout(P, -da);
      }
    }
    prev = now;
    hideHelp();
    invalidate();
  });
  const up = (e) => {
    if (!pts.delete(e.pointerId)) return;
    if (pts.size < 2) { prev = null; mode = null; }
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

// ---------- phone bottom sheet: peek (title only), half, full ----------
// Dragged by the handle or the header and snapping to the nearest height; tapping the handle opens or closes it.
const isPhone = () => matchMedia('(max-width: 640px)').matches;
function setSheet(s) {
  document.body.classList.toggle('sheet-peek', s === 'peek');
  document.body.classList.toggle('sheet-full', s === 'full');
}
const sheetState = () => (document.body.classList.contains('sheet-peek') ? 'peek' : document.body.classList.contains('sheet-full') ? 'full' : 'half');
function setupSheet() {
  const sb = $('panel');
  let startY = 0, startH = 0, dragging = false, moved = false;
  $('sheet-handle').addEventListener('click', () => { if (!moved) setSheet(sheetState() === 'peek' ? 'half' : 'peek'); });
  const down = (e) => {
    if (!isPhone() || e.target.closest('button:not(#sheet-handle), a')) return;
    dragging = true;
    moved = false;
    startY = e.clientY;
    startH = sb.getBoundingClientRect().height;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e) => {
    if (!dragging) return;
    const dy = e.clientY - startY;
    if (!moved && Math.abs(dy) < 6) return;
    if (!moved) { moved = true; document.body.classList.add('sheet-dragging'); }
    sb.style.height = `${Math.min(innerHeight - 40, Math.max(70, startH - dy))}px`;
  };
  const up = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('sheet-dragging');
    if (!moved) return;
    const h = sb.getBoundingClientRect().height;
    sb.style.height = '';
    const peek = $('sheet-handle').offsetHeight + sb.querySelector('header').offsetHeight + 22;
    const targets = [['peek', peek], ['half', innerHeight * 0.46], ['full', innerHeight - 56]];
    setSheet(targets.reduce((a, b) => (Math.abs(b[1] - h) < Math.abs(a[1] - h) ? b : a))[0]);
    setTimeout(() => { moved = false; }, 0); // the click after a drag is not a tap
  };
  for (const el of [$('sheet-handle'), sb.querySelector('header')]) {
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
}

// keep the view inside the frame and above the ground, moving camera and target together so the view never jumps
const _d = new THREE.Vector3();
const compassEl = $('compass'), tiltEl = document.querySelector('[data-nav="tilt"] .txt');
function constrainView() {
  const f = meta.frame, t = controls.target;
  const minX = f.minE - f.E0, maxX = f.maxE - f.E0, minZ = -(f.maxN - f.N0), maxZ = -(f.minN - f.N0);
  _d.set(Math.max(minX, Math.min(maxX, t.x)) - t.x, 0, Math.max(minZ, Math.min(maxZ, t.z)) - t.z);
  // the pivot follows the terrain under it (smoothly)
  _d.y = (heightAt(t.x + _d.x, t.z + _d.z) - t.y) * .25;
  let moved = false;
  if (_d.lengthSq() > 1e-4) { t.add(_d); camera.position.add(_d); moved = true; }
  const ground = heightAt(camera.position.x, camera.position.z) + 25;
  if (camera.position.y < ground) { camera.position.y = ground; moved = true; }
  return moved;
}

// ---------- rendering on demand ----------
// Nothing is drawn while the view is still. invalidate(true) also redraws the (static) shadow map.
let dirty = true;
function invalidate(shadows = false) {
  dirty = true;
  if (shadows && renderer) renderer.shadowMap.needsUpdate = true;
}
// adaptive resolution: on slow GPUs with high-density screens drop the pixel ratio while frames are slow
const maxRatio = Math.min(devicePixelRatio, 2);
let frameAvg = 16, lastT = 0, ratioCheck = 0;
function adaptResolution(t) {
  const dt = t - lastT;
  lastT = t;
  if (dt > 0 && dt < 200) frameAvg = frameAvg * .9 + dt * .1;
  if (t - ratioCheck < 1500) return;
  ratioCheck = t;
  const r = renderer.getPixelRatio();
  if (frameAvg > 30 && r > 1) renderer.setPixelRatio(Math.max(1, r - .25));
  else if (frameAvg < 18 && r < maxRatio) renderer.setPixelRatio(Math.min(maxRatio, r + .25));
  if (renderer.getPixelRatio() !== r) { composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(innerWidth, innerHeight); }
}
const TRUNKS_MAX_DIST = 1800;
// The shadow map covers what the camera sees: the whole town from far away, a few hundred metres up close
// (sharper shadows in the streets). It is redrawn only when the view has moved or zoomed enough.
const SUN_DIR = new THREE.Vector3(1900, 1150, 1500).normalize(); // about 28 degrees above the horizon
let shadowKey = '';
function fitShadow(dist) {
  const size = Math.min(3700, Math.max(220, dist * 1.4));
  const snap = size / 4; // move the shadow area in quarter steps
  const t = controls.target;
  const cx = Math.round(t.x / snap) * snap, cz = Math.round(t.z / snap) * snap;
  const key = `${Math.round(Math.log2(size) * 4)}|${cx}|${cz}`;
  if (key === shadowKey) return;
  shadowKey = key;
  const sz = 2 ** (Math.round(Math.log2(size) * 4) / 4) * 1.25;
  const cam = sun.shadow.camera;
  cam.left = -sz; cam.right = sz; cam.top = sz; cam.bottom = -sz;
  cam.near = 10; cam.far = sz * 2 + 3000;
  cam.updateProjectionMatrix();
  const y = heightAt(cx, cz);
  sun.target.position.set(cx, y, cz);
  sun.position.set(cx, y, cz).addScaledVector(SUN_DIR, sz + 1500);
  sun.target.updateMatrixWorld();
  sun.shadow.normalBias = Math.max(0.3, sz / 1500);
  renderer.shadowMap.needsUpdate = true;
}
function loop(t) {
  requestAnimationFrame(loop);
  if (state.playing) {
    const y = Math.round(playFrom + ((t - playT0) / 1000) * ((2026 - PLAY_FROM) / PLAY_SECONDS));
    if (y >= 2026) { setYear(2026); stopPlay(); } else if (y !== state.year) setYear(y);
  }
  if (anim) { stepAnim(t); dirty = true; }
  if (controls.update()) dirty = true;
  if (constrainView()) dirty = true;
  if (!dirty) { lastT = 0; return; }
  scalePins();
  dirty = false;
  const o = orbitOf();
  compassEl.style.transform = `rotate(${o.azim}rad)`;
  const tilt = o.polar > .3 ? '2D' : '3D';
  if (tiltEl.textContent !== tilt) tiltEl.textContent = tilt;
  if (treeGroup) treeGroup.children[1].visible = o.dist < TRUNKS_MAX_DIST; // trunks are invisible from far away
  if (kerbMesh) kerbMesh.visible = o.dist < KERB_MAX_DIST && state.ground === 'mapa';
  if (railMesh) railMesh.visible = o.dist < KERB_MAX_DIST && state.ground === 'mapa';
  if (signalGroup) signalGroup.visible = o.dist < KERB_MAX_DIST;
  if (stopGroup) stopGroup.visible = state.stops && o.dist < STOPS_MAX_DIST;
  fitShadow(o.dist);
  if (lastT) adaptResolution(t); else lastT = t;
  if (tileLayer) tileLayer.update();
  composer.render();
}

// ---------- start ----------
(async () => {
  try {
    readHash();
    await load();
    progress('Aixecant el relleu…', .35);
    setupScene();
    buildTerrain();
    await new Promise((r) => setTimeout(r));
    progress('Pintant els carrers…', .5);
    drawGround();
    await new Promise((r) => setTimeout(r));
    progress('Construint ' + new Intl.NumberFormat('ca').format(bdata.b.length) + ' edificis…', .7);
    await new Promise((r) => setTimeout(r));
    buildBuildings();
    progress('Plantant arbres…', .85);
    await new Promise((r) => setTimeout(r));
    buildTrees();
    setupTiles();
    loadKerbs().catch((e) => console.warn('kerbs', e));
    loadRails().catch((e) => console.warn('rails', e));
    loadBridges().catch((e) => console.warn('bridges', e));
    loadSignals().catch((e) => console.warn('signals', e));
    loadTransit().catch((e) => console.warn('transit', e));
    loadPlaces().catch((e) => console.warn('places', e));
    setupUI();
    setupPicking();
    setupNav();
    setMode(state.mode);
    setGround(state.ground);
    setYear(state.year);
    frameCamera();
    if (import.meta.env.DEV) window.__app = { renderer, scene, camera, controls, meta: () => meta, tiles: () => tileLayer, setGround, composer };
    progress('Fet', 1);
    requestAnimationFrame(loop);
    setTimeout(() => $('loader').classList.add('done'), 150);
    // the detailed ground arrives after the first view is on screen
  } catch (e) {
    console.error(e);
    progress('No s\'han pogut carregar les dades: ' + e.message, 0);
  }
})();
