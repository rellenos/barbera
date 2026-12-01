# Barberà 3D

Barberà del Vallès en 3D, construïda amb dades obertes. Eina no oficial.

- **Edificis**: Cadastre (INSPIRE Buildings): planta, nombre de plantes, ús, any de construcció, habitatges i superfície. L'alçada s'estima a partir de les plantes.
- **Relleu**: ICGC, model d'elevacions del terreny de 5 m (WCS).
- **Planejament**: AMB, planejament urbanístic refós (qualificació i volumetria). Sense valor normatiu.
- **Carrers, verd, aigua i tren**: © OpenStreetMap (Overpass).
- **Límit municipal**: ICGC, divisions administratives 1:5.000.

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
