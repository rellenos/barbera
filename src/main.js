// Barberà 3D: terrain (ICGC), buildings (Catastro), planning (AMB) and streets (OSM) in a Three.js scene.
// Scene units are metres. x = easting - E0, z = -(northing - N0), y = height above meta.terrain.base.
import './style.css';
import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';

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
  mode: 'us', ground: 'mapa', year: 2026, playing: false, selected: -1,
};
let meta, terrain, bdata, zones = [], osm = [];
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
  ]);
  meta = m; terrain = new Uint16Array(t); bdata = b; zones = z; osm = o;
  $('generated').textContent = 'dades de ' + new Date(meta.generated).toLocaleDateString('ca', { month: 'long', year: 'numeric' });
}

// ---------- scene ----------
function setupScene() {
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  $('scene').appendChild(renderer.domElement);

  scene = new THREE.Scene();
  const sky = new THREE.Color('#d6e1ea');
  scene.background = sky;
  scene.fog = new THREE.Fog(sky, 3500, 9000);

  camera = new THREE.PerspectiveCamera(35, innerWidth / innerHeight, 5, 20000);
  controls = new MapControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = .08;
  controls.minDistance = 80;
  controls.maxDistance = 7000;
  controls.maxPolarAngle = 1.32;
  controls.screenSpacePanning = false;
  controls.zoomToCursor = true;

  scene.add(new THREE.HemisphereLight('#e6eef7', '#a89a80', 1.15));
  // low morning sun from the south-east
  sun = new THREE.DirectionalLight('#ffeed6', 3.3);
  sun.position.set(1800, 1500, 1400);
  sun.castShadow = true;
  const s = sun.shadow;
  s.mapSize.set(4096, 4096);
  s.camera.left = -3200; s.camera.right = 3200; s.camera.top = 3200; s.camera.bottom = -3200;
  s.camera.near = 100; s.camera.far = 7000;
  s.bias = -0.0004; s.normalBias = 1.2;
  scene.add(sun, sun.target);

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    fitView();
    renderer.setSize(innerWidth, innerHeight);
  });
}

// ---------- terrain ----------
function buildTerrain() {
  const { nx, ny, cell } = meta.terrain;
  const f = meta.frame;
  const x0 = f.minE - f.E0, zN = -(f.maxN - f.N0); // north-west corner
  const pos = new Float32Array(nx * ny * 3), uv = new Float32Array(nx * ny * 2);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const i = r * nx + c;
    pos[i * 3] = x0 + c * cell;
    pos[i * 3 + 1] = terrain[i] / 100;
    pos[i * 3 + 2] = zN + r * cell;
    uv[i * 2] = c / (nx - 1);
    uv[i * 2 + 1] = 1 - r / (ny - 1);
  }
  const idx = new Uint32Array((nx - 1) * (ny - 1) * 6);
  let k = 0;
  for (let r = 0; r < ny - 1; r++) for (let c = 0; c < nx - 1; c++) {
    const a = r * nx + c, b = a + 1, d = a + nx, e = d + 1;
    idx[k++] = a; idx[k++] = d; idx[k++] = b;
    idx[k++] = b; idx[k++] = d; idx[k++] = e;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();

  groundCanvas = document.createElement('canvas');
  const W = f.maxE - f.minE, H = f.maxN - f.minN;
  const max = Math.min(renderer.capabilities.maxTextureSize, 8192);
  const scale = Math.min(max / W, max / H, 1.5);
  groundCanvas.width = Math.round(W * scale);
  groundCanvas.height = Math.round(H * scale);
  groundCanvas.scale = scale;
  groundTex = new THREE.CanvasTexture(groundCanvas);
  groundTex.colorSpace = THREE.SRGBColorSpace;
  groundTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  const mesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ map: groundTex }));
  mesh.receiveShadow = true;
  scene.add(mesh);

  heightAt = (x, z) => { // bilinear on the mesh grid
    const fc = (x - x0) / cell, fr = (z - zN) / cell;
    const c = Math.max(0, Math.min(nx - 2, Math.floor(fc))), r = Math.max(0, Math.min(ny - 2, Math.floor(fr)));
    const tx = Math.min(1, Math.max(0, fc - c)), ty = Math.min(1, Math.max(0, fr - r));
    const h = (cc, rr) => terrain[rr * nx + cc] / 100;
    return (h(c, r) * (1 - tx) + h(c + 1, r) * tx) * (1 - ty) + (h(c, r + 1) * (1 - tx) + h(c + 1, r + 1) * tx) * ty;
  };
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

  // dim everything outside the municipality and draw its limit
  ctx.beginPath();
  ctx.rect(0, 0, groundCanvas.width, groundCanvas.height);
  for (const poly of meta.boundary) for (const r of poly) pathRing(r);
  ctx.fillStyle = GROUND.outside;
  ctx.fill('evenodd');
  ctx.beginPath();
  for (const poly of meta.boundary) pathRing(poly[0]);
  ctx.lineWidth = Math.max(1.5, 3 * s);
  ctx.strokeStyle = 'rgba(200,16,46,.75)';
  ctx.setLineDash([10 * s, 7 * s]);
  ctx.stroke();
  ctx.setLineDash([]);
  groundTex.needsUpdate = true;
}

// ---------- buildings ----------
const partHeight = (floors, use) => {
  if (floors <= 0) return 0.6;
  if (use === 2) return floors === 1 ? 8 : 4.2 * floors; // industrial
  if (use === 4 || use === 5) return floors === 1 ? 6 : 3.8 * floors; // retail, public
  if (use === 1) return 4.5 * floors; // agriculture
  return 3.05 * floors + 1;
};

function buildBuildings() {
  const B = bdata.b, P = bdata.p;
  const pos = [], nrm = [], year = [], baseY = [];
  partStart = new Int32Array(P.length + 1);
  const v2 = (x, y) => new THREE.Vector2(x, y);
  for (let pi = 0; pi < P.length; pi++) {
    partStart[pi] = pos.length / 3;
    const [bi, floors, , ground, , rings] = P[pi];
    const bld = B[bi];
    const y0 = ground / 10, y1 = y0 + partHeight(floors, bld[1]), yb = y0 - 2;
    const yr = bld[2] || 0;
    // rings in metres; outer CCW, holes CW (in E/N)
    const rr = rings.map((r, k) => {
      const pts = [];
      for (let i = 0; i < r.length; i += 2) pts.push(v2(r[i] / 10, r[i + 1] / 10));
      const cw = THREE.ShapeUtils.isClockWise(pts);
      if ((k === 0 && cw) || (k > 0 && !cw)) pts.reverse();
      return pts;
    });
    // walls
    for (const ring of rr) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const dE = b.x - a.x, dN = b.y - a.y, len = Math.hypot(dE, dN) || 1;
        const nx = dN / len, nz = dE / len; // right-hand normal in E/N, mapped to x/z (z = -N)
        const ax = a.x, az = -a.y, bx = b.x, bz = -b.y;
        pos.push(ax, yb, az, bx, yb, bz, bx, y1, bz, ax, yb, az, bx, y1, bz, ax, y1, az);
        for (let k = 0; k < 6; k++) { nrm.push(nx, 0, nz); year.push(yr); baseY.push(yb); }
      }
    }
    // roof
    const tris = THREE.ShapeUtils.triangulateShape(rr[0], rr.slice(1));
    const flat = rr.flat();
    for (const t of tris) for (const k of t) {
      pos.push(flat[k].x, y1, -flat[k].y);
      nrm.push(0, 1, 0); year.push(yr); baseY.push(yb);
    }
  }
  partStart[P.length] = pos.length / 3;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(pos.length), 3));
  g.setAttribute('aYear', new THREE.Float32BufferAttribute(year, 1));
  g.setAttribute('aBase', new THREE.Float32BufferAttribute(baseY, 1));
  g.computeBoundingSphere();

  const uYear = { value: state.year };
  const grow = (shader) => {
    shader.uniforms.uYear = uYear;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aYear;\nattribute float aBase;\nuniform float uYear;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nfloat grow = clamp((uYear - aYear) / 2.0 + 1.0, 0.0, 1.0);\ntransformed.y = mix(aBase, transformed.y, grow);');
  };
  buildingMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  buildingMat.onBeforeCompile = grow;
  buildingMat.userData.uYear = uYear;
  buildingMesh = new THREE.Mesh(g, buildingMat);
  buildingMesh.castShadow = true;
  buildingMesh.receiveShadow = true;
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = grow;
  buildingMesh.customDepthMaterial = depth;
  scene.add(buildingMesh);
}

const hex = (c) => new THREE.Color(c);
function partColor(pi) {
  const p = bdata.p[pi], b = bdata.b[p[0]];
  switch (state.mode) {
    case 'any': return b[2] ? AGE.find((a) => b[2] <= a.to).c : UNKNOWN;
    case 'alcada': return p[1] > 0 ? FLOORS.find((a) => p[1] <= a.to).c : UNKNOWN;
    case 'potencial': {
      if (p[4] < 0 || p[1] <= 0) return UNKNOWN;
      return POTENTIAL.find((a) => a.test(p[4] - p[1])).c;
    }
    default: return b[1] >= 0 ? USE_COLORS[b[1]] : UNKNOWN;
  }
}
function paintBuildings() {
  const col = buildingMesh.geometry.attributes.color;
  const cache = new Map();
  const sel = new THREE.Color('#ffd23f');
  for (let pi = 0; pi < bdata.p.length; pi++) {
    const isSel = state.selected >= 0 && bdata.p[pi][0] === state.selected;
    let c;
    if (isSel) c = sel;
    else {
      const h = partColor(pi);
      c = cache.get(h) || cache.set(h, hex(h)).get(h); // THREE.Color converts hex (sRGB) to linear
    }
    for (let v = partStart[pi]; v < partStart[pi + 1]; v++) col.setXYZ(v, c.r, c.g, c.b);
  }
  col.needsUpdate = true;
}

// ---------- legend ----------
function renderLegend() {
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
  const rows = [
    ['Any de construcció', b[2] ? b[2] : '—'],
    ['Plantes', maxF > 0 ? maxF : '—'],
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
  let down = null;
  const el = renderer.domElement;
  el.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  el.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
    ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const hit = ray.intersectObject(buildingMesh)[0];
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
}
function writeHash() {
  history.replaceState(null, '', '#' + state.mode + (state.ground !== 'mapa' ? '/' + state.ground : ''));
}
function readHash() {
  const [m, g] = location.hash.slice(1).split('/');
  if (MODES[m]) state.mode = m;
  if (g === 'planejament') state.ground = g;
}
function setupUI() {
  $('mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });
  $('ground').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setGround(b.dataset.ground); });
  $('year').addEventListener('input', (e) => { stopPlay(); setYear(+e.target.value); });
  $('play').addEventListener('click', () => (state.playing ? stopPlay() : startPlay()));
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
  const ty = heightAt(cx, cz);
  controls.target.set(cx, ty, cz);
  const phone = innerWidth < 640;
  camera.position.set(cx + 500, ty + (phone ? 2400 : 1500), cz + (phone ? 2000 : 1800));
  fitView();
  controls.update();
}
// keep the scene centred in the area not covered by the panel (left on desktop, bottom on phones)
function fitView() {
  const panel = $('panel').getBoundingClientRect();
  const phone = innerWidth < 640;
  const dx = phone ? 0 : (panel.right + 16) / 2;
  const dy = phone ? (innerHeight - panel.top) / 2 : 0;
  camera.setViewOffset(innerWidth, innerHeight, -dx, dy, innerWidth, innerHeight);
}

function loop(t) {
  if (state.playing) {
    const y = Math.round(playFrom + ((t - playT0) / 1000) * ((2026 - PLAY_FROM) / PLAY_SECONDS));
    if (y >= 2026) { setYear(2026); stopPlay(); } else if (y !== state.year) setYear(y);
  }
  // keep the target inside the frame
  const f = meta.frame;
  controls.target.x = Math.max(f.minE - f.E0, Math.min(f.maxE - f.E0, controls.target.x));
  controls.target.z = Math.max(-(f.maxN - f.N0), Math.min(-(f.minN - f.N0), controls.target.z));
  controls.update();
  // shadow camera follows the view so detail is kept where the user looks
  sun.target.position.copy(controls.target);
  sun.position.copy(controls.target).add(new THREE.Vector3(1800, 1500, 1400));
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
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
    setupUI();
    setupPicking();
    setMode(state.mode);
    setGround(state.ground);
    setYear(state.year);
    frameCamera();
    progress('Fet', 1);
    requestAnimationFrame(loop);
    setTimeout(() => $('loader').classList.add('done'), 150);
  } catch (e) {
    console.error(e);
    progress('No s\'han pogut carregar les dades: ' + e.message, 0);
  }
})();
