// Places: the main public buildings, services and infrastructure of Barberà, as floating pins in the viewer.
// The list is curated (below) and each entry is looked up in three open sources, which give its position and
// are cited on its card:
//   OSM      OpenStreetMap (Overpass): amenities, sports, heritage, infrastructure (data/raw/osm-poi.json)
//   Gencat   Generalitat de Catalunya, "Equipaments de Catalunya" (analisi.transparenciacatalunya.cat, 8gmd-gz7i)
//   Wikidata items located in Barberà del Vallès (Q13916)
// The position comes from the first source that has it (in that order). Bus stops come from Xarxa.

// [name shown, category, { osm, gen, wd }: regular expressions on the name in each source]
const LIST = [
  ['Ajuntament de Barberà del Vallès', 'admin', { osm: /^Ajuntament de Barberà/, gen: /^Ajuntament de Barberà del Vallès/, wd: /^casa consistorial/i }],
  ['Policia Local', 'seguretat', { osm: /^Policia Local/, gen: /^Policia Local de Barberà/ }],
  ['Comissaria dels Mossos d\'Esquadra', 'seguretat', { osm: /Mossos/, gen: /Mossos d'Esquadra a Barberà/ }],
  ['Oficina de Justícia (Jutjat de pau)', 'admin', { osm: /Juzgado de Paz/, gen: /^Oficina de Justícia de Barberà del Vallès/ }],
  ['Oficina de Treball', 'admin', { gen: /^Oficina de Treball de Barberà/ }],
  ['Oficina de Correus', 'admin', { osm: /Correos/ }],
  ['CAP Rosa dels Vents', 'salut', { osm: /Rosa dels Vents/ }],
  ['Ambulatori', 'salut', { osm: /^Ambulatori$/ }],
  ['Institut Can Planas', 'educacio', { osm: /^Institut Can Planas/, gen: /^Institut Can Planas/, wd: /^Institut Can Planas/ }],
  ['Institut La Romànica', 'educacio', { osm: /^Institut La Romànica/, gen: /^Institut La Romànica/, wd: /^Institut La Romànica/ }],
  ['Institut Bitàcola', 'educacio', { gen: /^Institut Bitàcola/, wd: /^Institut Bitàcola/ }],
  ['Institut Escola Can Llobet', 'educacio', { osm: /^Institut Escola Can Llobet/, gen: /^Institut Escola Can Llobet/, wd: /^Institut Escola Can Llobet/ }],
  ['Escola Can Serra', 'educacio', { osm: /^Escola Can Serra/, gen: /^Escola Can Serra/, wd: /^Escola Can Serra/ }],
  ['Escola Elisa Badia', 'educacio', { osm: /^Escola Elisa Badia/, gen: /^Escola Elisa Badia/, wd: /^Escola Elisa Badia/ }],
  ['Escola Marta Mata', 'educacio', { osm: /^Escola Marta Mata/, gen: /^Escola Marta Mata/, wd: /^Escola Marta Mata/ }],
  ['Escola Miquel Martí i Pol', 'educacio', { osm: /^Escola Miquel Martí/, gen: /^Escola Miquel Martí/, wd: /^Escola Miquel Martí/ }],
  ['Escola Pablo Picasso', 'educacio', { osm: /^Escola Pablo Picasso/, gen: /^Escola Pablo Picasso/, wd: /^Escola Pablo Picasso/ }],
  ['Escola del Bosc', 'educacio', { osm: /^Escola del Bosc/, gen: /^Escola del Bosc/, wd: /^Escola del Bosc/ }],
  ['Escola de Música Municipal', 'educacio', { gen: /^Esc\. de Música/ }],
  ['Centre de Formació d\'Adults', 'educacio', { gen: /^CFA Barberà/ }],
  ['Llar d\'infants La Blava', 'educacio', { osm: /La Blava/, gen: /La Blava/ }],
  ['Llar d\'infants La Rondalla', 'educacio', { osm: /La Rondalla/, gen: /La Rondalla/ }],
  ['Llar d\'infants Xerinola', 'educacio', { gen: /Xerinola/ }],
  ['Llar d\'infants La Baldufa', 'educacio', { gen: /La Baldufa/ }],
  ['Llar d\'infants El Bosquet', 'educacio', { gen: /El Bosquet/ }],
  ['Biblioteca Esteve Paluzie', 'cultura', { osm: /^Biblioteca Esteve Paluzi/, gen: /ESTEVE PALUZIE/, wd: /^Biblioteca Esteve Paluzie/ }],
  ['Teatre Municipal La Cooperativa', 'cultura', { osm: /Cooperativa/, gen: /^TEATRE MUNICIPAL COOPERATIVA/, wd: /^Teatre Municipal Cooperativa/ }],
  ['Auditori Maria Feliu', 'cultura', { gen: /^AUDITORI MARIA FELIU/ }],
  ['Casal de Cultura', 'cultura', { gen: /^CASAL DE CULTURA/ }],
  ['Centre Cívic Ca n\'Amiguet', 'cultura', { osm: /^Centre Cívic Ca n'Amiguet/, gen: /^CENTRE CÍVIC CA N'AMIGUET/ }],
  ['Torre d\'en Gorgs', 'cultura', { osm: /^Torre d'en Gorgs/, gen: /^TORRE D'EN GORGS/, wd: /^Torre d'en Gorgs/ }],
  ['Cinemes Yelmo Baricentro', 'cultura', { osm: /YELMO/i, gen: /YELMO/ }],
  ['Complex poliesportiu Can Llobet', 'esport', { osm: /^Complex poliesportiu Can Llobet/ }],
  ['Zona esportiva Maria Reverter', 'esport', { osm: /^Zona esportiva municipal Maria Reverter/, gen: /^IEM MARIA REVERTER/ }],
  ['Camp de futbol Antoni Serra i Pujol', 'esport', { osm: /^Camp de futbol Antoni Serra/ }],
  ['Poliesportiu Can Serra', 'esport', { osm: /^Poliesportiu Can Serra/ }],
  ['Instal·lació esportiva Elisa Badia', 'esport', { gen: /ELISA BADIA/ }],
  ['Skate park', 'esport', { gen: /^SKATE PARK/ }],
  ['Mercat Onze de Setembre', 'comerc', { osm: /^Mercat Onze de Setembre/, wd: /^Mercat Onze de Setembre/ }],
  ['Mercat setmanal', 'comerc', { osm: /^Mercat Setmanal/ }],
  ['Centre comercial Baricentro', 'comerc', { osm: /^Baricentro$/, wd: /^Centre Comercial Baricentro/ }],
  ['Santa Maria de Barberà (romànica)', 'patrimoni', { osm: /^Santa Maria de Barberà/, wd: /^Santa Maria de Barberà/ }],
  ['Parròquia de Santa Maria', 'patrimoni', { osm: /^Parròquia de Santa Maria/, wd: /^Santa Maria$/ }],
  ['Castell de Barberà', 'patrimoni', { osm: /^Castell de Barberà/, wd: /^castell de Barberà/i }],
  ['Torre de Ca n\'Altimira', 'patrimoni', { osm: /^Torre de ca n'Alt[ai]mira/i, wd: /^Torre de Ca n'Altimira/ }],
  ['Can Simeon', 'patrimoni', { osm: /^Can Simeon/, wd: /^Can Simeon/ }],
  ['Torre d\'en Mateu', 'patrimoni', { wd: /^Torre d'en Mateu/ }],
  ['Can Salvatella', 'patrimoni', { wd: /^Can Salvatella$/ }],
  ['Molí del Gall', 'patrimoni', { wd: /^Molí del Gall/ }],
  ['Molí d\'en Santo', 'patrimoni', { wd: /^Molí d'en Santo/ }],
  ['Molí Vermell', 'patrimoni', { wd: /^Molí Vermell/ }],
  ['Font de la Dona', 'patrimoni', { wd: /^font de la Dona/i }],
  ['Monument "A la gent de Barberà"', 'patrimoni', { wd: /^A la gent de Barberà/ }],
  ['Estació de Barberà del Vallès (R4)', 'transport', { wd: /^Estació de Barberà del Vallès/ }],
  ['Deixalleria', 'infra', { gen: /^DEIXALLERIA DE BARBERÀ DEL VALLÈS/ }],
  ['Depuradora d\'aigües industrials', 'infra', { osm: /^Planta depuradora/ }],
  ['Depuradora', 'infra', { osmTag: (t) => t.man_made === 'wastewater_plant' && !t.name }],
  ['Subestació elèctrica', 'infra', { osm: /^SET Barber/ }],
  ['Cementiri de Barberà', 'infra', { osm: /^Cementiri de Barberà/, wd: /^cementiri de Barberà/i }],
  ['Cementiri de la Romànica', 'infra', { osm: /^Cementiri de la Romànica/ }],
  ['Tanatori', 'infra', { osm: /^Tanatori/ }],
  ['Polígon industrial Can Salvatella', 'industria', { wd: /^Polígon industrial Can Salvatella/ }],
  ['Polígon industrial Santiga', 'industria', { wd: /^Polígon industrial Santiga/ }],
  ['Polígon industrial Santa Maria A', 'industria', { wd: /^Polígon industrial Santa Maria A/ }],
  ['Polígon industrial Santa Maria B', 'industria', { wd: /^Polígon industrial Santa Maria B/ }],
  ['Parc Central del Vallès', 'parc', { osm: /^Parc Central del Vallès/, wd: /^Parc Central del Vallès/ }],
  ['Parc de Can Serra', 'parc', { wd: /^Parc de Can Serra/ }],
  ['Parc d\'Europa', 'parc', { gen: /^PARC EUROPA/ }],
  ['Parc de Ca n\'Amiguet', 'parc', { gen: /^PARC DE CA N'AMIGUET/ }],
];

/**
 * @param src { osm: [{ tags, lon, lat }], gen: [{ nom, longitud, latitud }], wd: [{ label, lon, lat }] }
 * @param top (x, y) -> height of the tallest thing around the point above the ground (m)
 */
export function buildPlaces(src, toUtm, inMuni, top, log) {
  const out = [], missing = [];
  for (const [name, cat, m] of LIST) {
    const found = [];
    const osm = src.osm.find((e) => (m.osm && m.osm.test(e.tags.name || '')) || (m.osmTag && m.osmTag(e.tags)));
    if (osm) found.push(['OpenStreetMap', toUtm(osm.lon, osm.lat)]);
    const gen = m.gen && src.gen.find((e) => m.gen.test(e.nom || ''));
    // the UTM coordinates of the catalogue (ETRS89): some entries have broken longitudes and latitudes
    if (gen) found.push(['Generalitat (Equipaments)', +gen.utmx > 2e5 && +gen.utmx < 9e5 ? [+gen.utmx, +gen.utmy] : toUtm(+gen.longitud, +gen.latitud)]);
    const wd = m.wd && src.wd.find((e) => m.wd.test(e.label));
    if (wd) found.push(['Wikidata', toUtm(wd.lon, wd.lat)]);
    const inside = found.filter(([, p]) => inMuni(p[0], p[1]));
    if (!inside.length) { missing.push(name); continue; }
    const [x, y] = inside[0][1];
    out.push({ n: name, c: cat, s: found.map(([s]) => s), x, y, h: Math.max(10, top(x, y) + 7), wd: wd ? wd.id : undefined });
  }
  log(`  ${out.length} places${missing.length ? ` (not found: ${missing.join(', ')})` : ''}`);
  return out;
}

// bus stops of Xarxa inside the model, with the lines that stop there. The same stop often comes several times
// (one per feed or per operator): stops within 30 m that share a line are one, with the lines of all of them
// (each line once, by its number).
export function buildStops(index, toUtm, inMuni, log) {
  const raw = [];
  for (const s of index.stops) {
    const [x, y] = toUtm(s.x, s.y);
    if (!inMuni(x, y)) continue;
    const lines = [...new Set(s.r || [])].map((i) => index.routes[i]).filter((r) => r && r.m !== 'rail')
      .map((r) => [r.s, '#' + String(r.c || '888888').replace('#', ''), r.id]);
    if (lines.length) raw.push({ n: s.n, x, y, l: lines, k: 1 });
  }
  const out = [];
  for (const s of raw) {
    const names = new Set(s.l.map((l) => l[0]));
    const m = out.find((o) => Math.hypot(o.x - s.x, o.y - s.y) < 30 && o.l.some((l) => names.has(l[0])));
    if (!m) { out.push({ ...s, l: [...s.l] }); continue; }
    m.x = (m.x * m.k + s.x) / (m.k + 1); m.y = (m.y * m.k + s.y) / (m.k + 1); m.k++;
    m.l.push(...s.l);
    if (s.n.length < m.n.length) m.n = s.n;
  }
  for (const o of out) {
    const seen = new Set();
    o.l = o.l.filter((l) => (seen.has(l[0]) ? false : seen.add(l[0])));
    o.l.sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'ca', { numeric: true }));
    delete o.k;
  }
  log(`  ${out.length} bus stops (from ${raw.length} in the feeds)`);
  return out;
}
