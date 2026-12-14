import { SaxesParser } from 'saxes';
import { fromArrayBuffer } from 'geotiff';

export function coordinates(lat, lon) {
  if (lat === undefined || lon === undefined || lat === null || lon === null || lat === '' || lon === '') {
    throw new Error('Missing geographic coordinates.');
  }
  const point = { lat: Number(lat), lon: Number(lon) };
  if (!(Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180)) throw new Error('Invalid WGS84 coordinate.');
  return point;
}

function xmlElements(xml) {
  const parser = new SaxesParser();
  const elements = [];
  let way;
  let root = false;
  parser.on('doctype', () => { throw new Error('DOCTYPE is not supported in OSM XML.'); });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'osm') root = true;
    if (name === 'node') elements.push({ type: 'node', id: a.id, lat: a.lat, lon: a.lon });
    if (name === 'way') way = { type: 'way', id: a.id, nodes: [], tags: Object.create(null) };
    if (name === 'relation') way = { type: name, id: a.id, members: [], tags: Object.create(null) };
    if (way && name === 'member') way.members.push(a);
    if (way && name === 'nd') way.nodes.push(a.ref);
    if (way && name === 'tag') way.tags[a.k] = a.v;
  });
  parser.on('closetag', ({ name }) => {
    if (name === way?.type) {
      elements.push(way);
      way = undefined;
    }
  });
  parser.write(xml).close();
  if (!root) throw new Error('Expected an OSM XML document.');
  return elements;
}

export function osmElements(text) {
  const content = text.replace(/^\uFEFF/, '').trimStart();
  const elements = content.startsWith('<')
    ? xmlElements(content)
    : JSON.parse(content).elements;
  if (!Array.isArray(elements) || elements.length > 500_000) throw new Error('Expected an OSM XML or Overpass JSON extract with at most 500,000 elements.');
  const nodes = new Map(elements.filter(element => element.type === 'node' && element.visible !== false)
    .map(element => [String(element.id), coordinates(element.lat, element.lon)]));
  return { elements, nodes };
}

export function readOsm(text) {
  const { elements, nodes } = osmElements(text);
  const ways = [];
  const skipped = { missingGeometry: 0, excluded: 0 };
  for (const element of elements) {
    if (element.type !== 'way' || element.visible === false || !element.tags?.highway) continue;
    const tags = element.tags;
    const category = roadCategory(tags.highway);
    if (!category || tags.area === 'yes' || (tags.bridge && tags.bridge !== 'no') ||
        (tags.tunnel && tags.tunnel !== 'no')) {
      skipped.excluded++;
      continue;
    }
    const ids = element.nodes?.map(String) ?? [];
    const raw = element.geometry ?? ids.map(id => nodes.get(id));
    if (raw.length < 2 || raw.some(point => !point)) {
      skipped.missingGeometry++;
      continue;
    }
    const points = raw.map(({ lat, lon }, i) => ({ ...coordinates(lat, lon), nodeId: ids[i] }));
    if (tags.oneway === '-1') points.reverse();
    ways.push({ id: String(element.id), name: tags.name ?? null, highway: tags.highway, category, points });
  }
  return { ways, skipped };
}

function roadCategory(highway) {
  const type = highway.replace(/_link$/, '');
  if (['motorway', 'trunk'].includes(type)) return 'motorway';
  if (['primary', 'secondary', 'tertiary'].includes(type)) return 'arterial';
  if (['residential', 'living_street', 'unclassified', 'road'].includes(type)) return 'local';
  if (['service', 'track'].includes(type)) return 'service';
  return null;
}

export function readDem(text) {
  const tokens = text.replace(/^\uFEFF/, '').trim().split(/\s+/);
  const keys = new Set(['ncols', 'nrows', 'xllcorner', 'yllcorner', 'xllcenter', 'yllcenter', 'cellsize', 'nodata_value']);
  const header = {};
  let index = 0;
  while (keys.has(tokens[index]?.toLowerCase())) {
    const key = tokens[index++].toLowerCase();
    if (key in header) throw new Error('Duplicate ASCII grid header: ' + key);
    header[key] = Number(tokens[index++]);
  }
  const { ncols: cols, nrows: rows, cellsize: step, nodata_value: noData } = header;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols * rows > 4_000_000 ||
      !(step > 0) || !Object.values(header).every(Number.isFinite) || tokens.length - index !== cols * rows ||
      ('xllcorner' in header) !== ('yllcorner' in header) || ('xllcenter' in header) !== ('yllcenter' in header) ||
      ('xllcorner' in header) === ('xllcenter' in header)) {
    throw new Error('Invalid Esri ASCII grid header or cell count.');
  }
  const west = header.xllcorner ?? header.xllcenter - step / 2;
  const south = header.yllcorner ?? header.yllcenter - step / 2;
  const cells = Float64Array.from(tokens.slice(index), Number);
  if (!cells.every(Number.isFinite)) throw new Error('Invalid ASCII grid sample.');
  return makeGrid({ cols, rows, west, north: south + rows * step, dx: step, dy: step, cells, noData });
}

export async function readGeoTiff(bytes) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const tiff = await fromArrayBuffer(buffer);
  const image = await tiff.getImage();
  const keys = image.getGeoKeys();
  const directory = image.getFileDirectory();
  const scale = directory.getValue('ModelPixelScale');
  if (keys?.GeographicTypeGeoKey !== 4326 || keys.ProjectedCSTypeGeoKey ||
      directory.getValue('ModelTransformation') || !scale || !(scale[0] > 0) || !(scale[1] > 0)) {
    throw new Error('GeoTIFF must be a north-up geographic WGS84 raster (EPSG:4326).');
  }
  const cols = image.getWidth(), rows = image.getHeight();
  if (cols * rows > 4_000_000 || image.getSamplesPerPixel() !== 1) {
    throw new Error('GeoTIFF must be a single-band elevation raster with at most 4,000,000 pixels.');
  }
  const dx = scale[0], dy = scale[1];
  const [x, y] = image.getOrigin();
  const pointPixels = keys.GTRasterTypeGeoKey === 2;
  const west = pointPixels ? x - dx / 2 : x;
  const north = pointPixels ? y + dy / 2 : y;
  const cells = await image.readRasters({ samples: [0], interleave: true });
  return makeGrid({ cols, rows, west, north, dx, dy, cells, noData: image.getGDALNoData() });
}

function makeGrid({ cols, rows, west, north, dx, dy, cells, noData }) {
  const east = west + cols * dx;
  const south = north - rows * dy;
  if (!(west >= -180 && east <= 180 && south >= -90 && north <= 90)) throw new Error('DEM extent is outside WGS84 degrees.');
  const snap = n => Math.abs(n - Math.round(n)) < 1e-9 ? Math.round(n) : n;
  return {
    sample({ lat, lon }) {
      if (lon < west || lon > east || lat < south || lat > north) return null;
      const x = snap(Math.max(0, Math.min(cols - 1, (lon - west) / dx - 0.5)));
      const y = snap(Math.max(0, Math.min(rows - 1, (north - lat) / dy - 0.5)));
      const col = Math.floor(x), row = Math.floor(y);
      const tx = x - col, ty = y - row;
      let sum = 0;
      for (const [offsetX, offsetY, weight] of [
        [0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]
      ]) {
        if (weight === 0) continue;
        const value = cells[(row + offsetY) * cols + col + offsetX];
        if (!Number.isFinite(value) || value === noData) return null;
        sum += value * weight;
      }
      return sum;
    }
  };
}
