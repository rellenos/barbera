# Barberà 3D

Barberà del Vallès en 3D, construïda amb dades obertes. Eina no oficial.

- **Edificis**: Cadastre (INSPIRE Buildings): planta, nombre de plantes, ús, any de construcció, habitatges i superfície.
- **Alçades i cobertes**: ICGC, models de superfícies i del terreny del vol LiDAR de l'AMB 2022 (25 cm, GeoTIFF optimitzat per al núvol). Es llegeix la vista general d'1 m només de la zona amb peticions per rangs (`geotiff`). Per a cada part d'edifici s'ajusta una coberta plana, a dues aigües o a una vessant; on no hi ha dades (parts petites o edificis posteriors al 2022) l'alçada s'estima per les plantes.
- **Arbres**: vegetació de més de 2,5 m (LiDAR menys terreny) amb NDVI > 0,12 a l'ortofoto infraroja de l'ICGC (WMS, 2022), fora dels edificis. Cada màxim local és un arbre i la capçada surt de les cel·les més properes.
- **Relleu**: ICGC, model d'elevacions del terreny de 5 m (WCS).
- **Planejament**: AMB, planejament urbanístic refós (qualificació i volumetria). Sense valor normatiu.
- **Carrers, verd, aigua i tren**: © OpenStreetMap (Overpass).
- **Límit municipal**: ICGC, divisions administratives 1:5.000.

## Maqueta

Només es modela el terme municipal: el terreny es retalla pel límit (la textura del terra és transparent fora i
`alphaTest` el talla) i s'assenta sobre un sòcol, com una maqueta. Les descàrregues cobreixen el terme més 500 m
(memòria cau a `data/raw`); l'escena, el terme més 60 m. Arbres, carrers i zones només dins del terme.

## Modes

- Color dels edificis per **ús**, **antiguitat**, **plantes** o **potencial** (plantes permeses pel planejament menys les construïdes).
- Terra com a **mapa** o amb la **qualificació urbanística** de l'AMB.
- **Línia de temps**: els edificis apareixen segons l'any de construcció.
- Clic en un edifici: fitxa amb dades del Cadastre, foto de façana i zona urbanística.

## Desenvolupament

```sh
npm install
npm run data      # descarrega i prepara public/data (memòria cau a data/raw; --refresh per tornar a baixar)
npm run dev
```

Coordenades en ETRS89 / UTM 31N; a `public/data` es guarden en decímetres enters relatius a l'origen de l'escena (`meta.json` → `frame.E0`, `frame.N0`).

Nota: el servidor WCS de l'ICGC afegeix la resolució al nom de la cobertura; per demanar `icc:met5` cal enviar `COVERAGE=icc:met`.
