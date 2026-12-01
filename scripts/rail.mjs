// Railway track from the track axes of the AMB 1:1000 map (C_FERROCARRIL_VIA_AMPLA, one line per track):
//   - sleepers: concrete sleepers 2.6 x 0.24 m every 0.6 m, as quads painted on the ballast of the ground tiles
//   - rails: two lines per track at Iberian gauge (1668 mm), for the 3D steel rails of the viewer
// The ballast bed itself is drawn by the ground raster (ground.mjs).

const GAUGE = 1.668 + 0.07; // between rail centres
const SLEEPER_LEN = 2.6, SLEEPER_W = 0.24, SLEEPER_STEP = 0.6;

function resample(line) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
  const at = (s) => {
    let i = 1;
    while (i < line.length - 1 && cum[i] < s) i++;
    const a = line[i - 1], b = line[i], L = cum[i] - cum[i - 1] || 1e-9, t = Math.max(0, Math.min(1, (s - cum[i - 1]) / L));
    const tx = (b[0] - a[0]) / L, ty = (b[1] - a[1]) / L;
    return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], tx, ty };
  };
  return { len: cum.at(-1), at };
}

export function buildRail(tracks, log) {
  const sleepers = [], rails = [];
  let km = 0;
  for (const line of tracks) {
    if (line.length < 2) continue;
    const { len, at } = resample(line);
    if (len < 2) continue;
    km += len / 1000;
    for (let s = SLEEPER_STEP / 2; s < len; s += SLEEPER_STEP) {
      const { p, tx, ty } = at(s);
      const nx = -ty * SLEEPER_LEN / 2, ny = tx * SLEEPER_LEN / 2, ax = tx * SLEEPER_W / 2, ay = ty * SLEEPER_W / 2;
      sleepers.push([[p[0] + nx - ax, p[1] + ny - ay], [p[0] + nx + ax, p[1] + ny + ay], [p[0] - nx + ax, p[1] - ny + ay], [p[0] - nx - ax, p[1] - ny - ay]]);
    }
    // the rails: offset lines, sampled every metre so they follow the curves
    for (const side of [1, -1]) {
      const r = [];
      const n = Math.max(1, Math.ceil(len));
      for (let k = 0; k <= n; k++) {
        const { p, tx, ty } = at((len * k) / n);
        r.push([p[0] - ty * side * GAUGE / 2, p[1] + tx * side * GAUGE / 2]);
      }
      rails.push(r);
    }
  }
  log(`  ${tracks.length} tracks, ${km.toFixed(1)} km, ${sleepers.length} sleepers`);
  return { sleepers, rails };
}
