# Barberà des del cel

Barberà del Vallès en 3D, construïda amb dades obertes. Eina no oficial.

- **Edificis**: Cadastre (INSPIRE Buildings): planta, nombre de plantes, ús, any de construcció, habitatges i superfície.
- **Alçades i cobertes**: ICGC, models de superfícies i del terreny del vol LiDAR de l'AMB 2022 (25 cm, GeoTIFF optimitzat per al núvol). Es llegeix la vista general d'1 m només de la zona amb peticions per rangs (`geotiff`). Per a cada part d'edifici s'ajusta una coberta plana, a dues aigües o a una vessant; on no hi ha dades (parts petites o edificis posteriors al 2022) l'alçada s'estima per les plantes.
- **Arbres**: vegetació de més de 2,5 m (LiDAR menys terreny) amb NDVI > 0,12 a l'ortofoto infraroja de l'ICGC (WMS, 2022), fora dels edificis. Cada màxim local és un arbre i la capçada surt de les cel·les més properes.
- **Terra**: AMB, Mapa Topogràfic Metropolità 1:1000 (vol 2023), llegit del servei de mapes públic amb consultes REST (vectors amb Z), i parcel·les del Cadastre. A una graella de 0,5 m: espai privat = illes i parcel·les; el verd surt de la vegetació baixa (LiDAR + NDVI), dels parterres i jardins del MTM i d'OSM; els parcs urbans (menys de 8 ha) són pavimentats on no hi ha vegetació, amb sorra als parcs infantils, basses del MTM i explanades de terra; al camp, usos del sòl i rius d'OSM. Els camins (vials de vianants, bicicleta i pistes d'OSM i camins del MTM) es dibuixen com a terra piconada o paviment segons el ferm. D'aquest ràster únic surt una piràmide de tessel·les PNG indexades de 512 px (fins a 0,125 m/píxel on hi ha carrers i 0,25 m/píxel a la resta, `public/tiles/<z>/<x>_<y>.png`; els nivells més grossos són la mitjana dels quatre fills, com els mipmaps d'una textura, perquè un lloc es vegi igual de prop i de lluny) amb els passos de vianants i la pintura viària pintats i les vores suavitzades (antialiàsing, paleta pròpia per tessel·la). L'alfa de cada píxel guarda el tipus de superfície i el visor hi afegeix materials procedurals (gra de l'asfalt, panot amb junts, gespa clapejada, terra, balast, aigua) que s'esvaeixen amb la distància. El visor talla el relleu en tessel·les amb nivells de detall segons la distància.
- **Carrers de catàleg**: la calçada i les voreres no són les mesurades, sinó cintes d'amplada estàndard al llarg de la xarxa viària d'OpenStreetMap, que és un graf (les vies es toquen en nodes compartits): 3–3,6 m per carril segons el tipus i els carrils (o l'amplada si OSM la té), un carril d'aparcament als carrers de la ciutat i voreres d'1,5–3 m, estretes només si no hi caben entre les façanes. Les cintes s'uneixen amb una unió suau que arrodoneix les cantonades. Les rotondes rodones es tornen cercles perfectes (ajust per mínims quadrats) amb l'illa de gespa, i els carrers que hi arriben acaben al cercle; les ovalades se suavitzen. Els passos de vianants, els semàfors i els senyals de stop i cediu el pas surten dels nodes d'OSM, de manera que són on són de veritat: pas de zebra a cada pas marcat, línia de detenció davant dels semàfors (amb el semàfor en 3D a la vorera) i dels stops, línia discontínua als cediu el pas, línia central i separació de carrils (tallades als encreuaments) i, a les carreteres, línies de vora. Les vorades 3D segueixen el cantell de la calçada on hi ha vorera, verd o pista a l'altre costat.
- **Tren**: eixos de via del MTM (via ampla). Cada via és una banqueta de balast en 3D (4,2 m a la base, 2,9 m a dalt) amb travesses de formigó cada 0,6 m dibuixades pel shader i dos carrils d'acer a l'ample ibèric; de lluny, una franja de balast a les tessel·les.
- **Ponts**: les vies d'OSM amb bridge=yes (carreteres, tren, passeres), unides quan un viaducte ve partit en trams, són taulers 3D amb baranes, columnes amb biga on són prou alts i, a les carreteres, línies blanques. El tauler va recte d'estrep a estrep. Un pont de carretera o de vianants sobre una trinxera (l'autopista, una via) comença enrere, on el terreny comença a baixar: des de cada extrem lliure se segueix la carretera mentre el terreny encara puja (fins a 50 m) i l'estrep es posa allà, de manera que el tauler queda a nivell dels carrers que hi arriben; on és baix descansa sobre murs fins a terra (un terraplè) i més enllà sobre columnes. Només si així no deixa 3,4 m lliures fa una petita corba (el tren no). Els taulers units entre ells (un pont i les rampes que en surten) formen un conjunt amb una sola cota de dalt i només baixen a terra pels extrems lliures. Els taulers paral·lels (les dues calçades d'una autopista) s'estrenyen perquè no se solapin, com a molt fins a tres quarts de l'amplada. Sota el pont no es dibuixa la calçada ni el balast al terra. Els arbres sobre l'aigua o les vies es descarten.
- **Aigua i verd**: el shader del terra empeny les vores entre verd, camp, terra i aigua (i el paviment que hi toca) amb soroll, i tria la classe per majoria bilineal, de manera que les vores són irregulars i nítides i no una taca difuminada; la gespa té clapes, mates i fulles, i una vora una mica més fosca. L'aigua té to profund i clar a prop de la riba, ones, el cel reflectit en angle rasant (Fresnel) i la llum del sol.
- **Llum**: sol baix i càlid del sud-est, cel fred (ombres blavoses) i oclusió ambiental en pantalla (N8AO).
- **Foto**: ortofoto de l'ICGC (WMS `ortofoto_color_vigent`) demanada per tessel·les directament des del navegador.
- **Relleu**: ICGC, model d'elevacions del terreny de 5 m (WCS).
- **Planejament**: AMB, planejament urbanístic refós (qualificació i volumetria). Sense valor normatiu.
- **Carrers, verd, aigua i tren**: © OpenStreetMap (Overpass).
- **Línies de transport**: [Xarxa](https://xarxa.deiyx.cat) (`data/lines.geojson` i `data/index.json`, a partir del GTFS de l'ATM).
- **Llocs**: OpenStreetMap, Generalitat de Catalunya (Equipaments de Catalunya, analisi.transparenciacatalunya.cat) i Wikidata.
- **Límit municipal**: ICGC, divisions administratives 1:5.000.

## Maqueta

Només es modela el terme municipal, tallat com una maqueta:

- El límit (ICGC 1:5.000) s'eixampla on tallaria coses: els edificis que travessa entren sencers, i els carrers que hi corren paral·lels (a menys de 30 m) i les rotondes properes hi entren amb les voreres; l'espai entre la línia i el que s'hi afegeix es tanca (només allà) i el contorn es torna a traçar. Després se suavitza (Douglas–Peucker d'1,5 m i Chaikin) i aquesta mateixa línia talla el terreny (la textura del terra és transparent fora i `alphaTest` el retalla), el terra modelat, els arbres i les vorades.
- Sòcol de gruix constant (12 m sota el terreny a cada punt): la franja de dalt té el color del que hi ha a la vora (calçada, vorera, gespa o camp) amb una línia clara al cantell, i a sota tres estrats de terra amb la vora lleugerament ondulada.
- La cara de sota és el mateix terreny desplaçat cap avall; sota la maqueta hi ha una ombra difusa i el cel és un degradat CSS.

Les descàrregues cobreixen el terme més 500 m (memòria cau a `data/raw`); l'escena, el terme més 60 m.

## Modes

- Edificis **realistes** (per defecte: façanes clares i llises, teula als terrats inclinats, terrats plans de rajola, coberta metàl·lica a la indústria; colors inventats, fets al shader) o amb color per **ús**, **antiguitat**, **plantes** o **potencial** (plantes permeses pel planejament menys les construïdes).
- Terra com a **mapa** (tessel·les pròpies), **foto** (ortofoto de l'ICGC) o amb la **qualificació urbanística** de l'AMB.
- **Línia de temps**: els edificis apareixen segons l'any de construcció.
- **Línies de transport**: de [Xarxa](https://xarxa.deiyx.cat) (GTFS de l'ATM i altres), les línies amb parada a Barberà i els trens que la travessen, com a tubs 3D del color de cada línia uns metres per sobre del carrer. Cada línia s'enganxa al carrer d'OSM (o a la via del MTM) per on passa, i les que comparteixen carrer es posen una al costat de l'altra, a 1,1 m, en un ordre fix; el desplaçament se suavitza al llarg de la línia perquè als encreuaments el tub llisqui fins al seu lloc, i quin costat és quin s'encadena seguint les mateixes línies, de manera que l'ordre dels tubs es manté als girs (no s'entortolliguen). Una línia que ve de dos feeds (la mateixa d'operadors diferents) es dibuixa un cop, i les parades repetides es fusionen. Es poden amagar des del panell, i tocant un tub s'obre la fitxa de la línia amb l'enllaç a Xarxa.
- **Llocs i serveis**: unes 70 xinxetes de vidre (una gota translúcida del color de la categoria, amb reflexos i la icona a dins) flotant sobre els edificis i llocs importants (ajuntament, seguretat, salut, escoles, cultura, esports, mercats, patrimoni, estació, infraestructures, polígons i parcs), d'una llista feta a mà buscada a tres fonts: OpenStreetMap, el catàleg d'equipaments de la Generalitat i Wikidata (la posició, de la primera que el té; la fitxa diu en quines surt). Floten per sobre del més alt que hi ha al voltant (LiDAR). Les parades d'autobús de Xarxa són xinxetes petites, a prop de la càmera, i la fitxa en mostra les línies amb l'enllaç a Xarxa. Totes dues capes es poden amagar.
- **Mòbil**: un dit mou el mapa; pessigar fa zoom cap al punt entre els dits, girar dos dits fa rotar i lliscar-los amunt o avall inclina la vista. El panell és un full inferior amb tres alçades (només el títol, mig, sencer): s'arrossega per l'agafador o el títol, i tocar l'agafador l'amaga o el mostra.
- Clic en un edifici: fitxa amb dades del Cadastre, foto de façana i zona urbanística.

## Desenvolupament

```sh
npm install
npm run data      # descarrega i prepara public/data (memòria cau a data/raw; --refresh per tornar a baixar)
npm run dev
```

Coordenades en ETRS89 / UTM 31N; a `public/data` es guarden en decímetres enters relatius a l'origen de l'escena (`meta.json` → `frame.E0`, `frame.N0`).

Nota: el servidor WCS de l'ICGC afegeix la resolució al nom de la cobertura; per demanar `icc:met5` cal enviar `COVERAGE=icc:met`.
