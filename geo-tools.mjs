import { registerWorld } from './world.mjs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { calibrate, grades, localMeters, project, simplify } from './geo-math.mjs';
import { readDem, readGeoTiff, readOsm } from './geo-data.mjs';

const location = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) });
const latitude = z.number().min(-85).max(85);
const coord = z.number().min(-8_000_000).max(8_000_000);
const calibration = z.object({
  anchors: z.array(location.extend({ lat: latitude, x: coord, z: coord })).min(1).max(30),
  scale: z.number().min(0.001).max(50).optional(),
  rotationDegrees: z.number().min(-360).max(360).optional(),
  verticalScale: z.number().min(0).max(20).default(1),
  elevationOffset: coord.default(0)
});
const id = z.string().uuid();
const file = z.string().regex(/^[\w.-]+\.(?:osm|xml|json|asc|tiff?)$/i).max(180);
const webUrl = z.string().url().refine(value => /^https?:\/\//i.test(value));
const dataset = z.object({ file, sourceUrl: webUrl.optional() });
const osmDataset = dataset.extend({ file: file.refine(name => /\.(?:osm|xml|json)$/i.test(name), 'Use .osm, .xml or .json.') });
const dem = dataset.extend({
  file: file.refine(name => /\.(?:asc|tiff?)$/i.test(name), 'Use .asc, .tif or .tiff.'),
  attribution: z.string().trim().min(1).max(400),
  license: z.string().trim().min(1).max(120),
  licenseUrl: webUrl
});
const token = z.string().regex(/^[a-z0-9_]{1,12}$/);
const roadTypes = z.object({
  motorway: token.optional(), arterial: token.optional(), local: token.optional(), service: token.optional()
}).default({});
const longitudeDelta = (lon, origin) => ((lon - origin + 540) % 360) - 180;
const colors = { motorway: '#ffc05c', arterial: '#77d4ed', local: '#e1eaf2', service: '#95bd9d' };

async function readInput(work, dataset) {
  const filename = path.join(work, 'geo', dataset.file);
  const handle = await fs.open(filename, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 32_000_000) throw new Error('Geographic input must be a file of at most 32 MB.');
    const bytes = await handle.readFile();
    if (bytes.length > 32_000_000) throw new Error('Geographic input exceeds 32 MB.');
    return {
      bytes,
      provenance: { ...dataset, sha256: createHash('sha256').update(bytes).digest('hex') }
    };
  } finally { await handle.close(); }
}

const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const gridFrom = input => /\.asc$/i.test(input.provenance.file)
  ? readDem(decode(input.bytes)) : readGeoTiff(input.bytes);

function expandWay(way, transform, raster, distanceStep, shared, counts) {
  const geographic = [];
  for (let i = 0; i < way.points.length; i++) {
    const current = way.points[i];
    if (i > 0 && raster) {
      const previous = way.points[i - 1];
      const a = localMeters(previous, transform.origin);
      const b = localMeters(current, transform.origin);
      const intervals = Math.ceil(Math.hypot(a.x - b.x, a.z - b.z) / distanceStep);
      if (counts.sampled + geographic.length + intervals > 40_000) {
        throw new Error('Too many DEM samples. Use a smaller extract or a larger sample spacing.');
      }
      for (let j = 1; j < intervals; j++) {
        const t = j / intervals;
        geographic.push({
          lat: previous.lat + (current.lat - previous.lat) * t,
          lon: ((previous.lon + longitudeDelta(current.lon, previous.lon) * t + 540) % 360) - 180
        });
      }
    }
    geographic.push(current);
  }
  counts.sampled += geographic.length;
  if (counts.sampled > 40_000) throw new Error('Too many road samples. Use a smaller extract.');
  const fixed = new Set();
  const shape = [];
  for (const point of geographic) {
    const elevation = raster?.sample(point);
    if (elevation === null) return null;
    const projected = project({ ...point, elevation }, transform);
    if (Object.values(projected).some(value => Math.abs(value) > 8_000_000)) throw new Error('Projected coordinate is out of game bounds.');
    const last = shape.at(-1);
    if (last && projected.x === last.x && projected.z === last.z) continue;
    if (point.nodeId && shared.has(point.nodeId)) fixed.add(shape.length);
    shape.push(projected);
  }
  return { shape, fixed };
}

// Explicit ordered selection for a divided highway modeled by a two-way look.
export function singleCorridor(geometry, order, minimum=2) {
  if (geometry.warnings.some(w=>w.kind==='blocked')) throw new Error('Blocked road in source plan');
  const used=new Set(), points=[];
  let asset;
  for(const index of order){
    const chain=geometry.chains[Math.abs(index)-1];
    if(!chain || chain.closed || used.has(chain) || (asset && asset!==chain.asset))
      throw new Error('Expected distinct open chains of the same road type');
    used.add(chain);
    asset=chain.asset;
    const part=index<0?[...chain.points].reverse():chain.points;
    const last=points.at(-1), first=part[0];
    if(last && Math.hypot(last.x-first.x,last.y-first.y,last.z-first.z)>10)
      throw new Error('Corridor gap exceeds 10 units');
    points.push(...part);
  }
  return roadChains([{asset,closed:false,points:simplify(points,.85,.18)}],minimum);
}

export function roadChains(roads, min=2) {
  if (!Number.isFinite(min) || min < 1.3) throw new Error("Invalid minimum road length");
  const key=p=>[p.x,p.y,p.z].join(',');
  const degree=new Map();
  for(const r of roads) for(const [i,p] of r.points.entries()){
    const k=key(p);
    degree.set(k,(degree.get(k)??0)+(r.closed || (i && i<r.points.length-1)?2:1));
  }
  const chains=structuredClone(roads), warnings=[];
  for(const a of chains){
    if(a.closed || a.used) continue;
    a.ids=[a.osmWayId];
    for(const front of [false,true]) while(true){
      const k=key(a.points.at(front?0:-1));
      if(degree.get(k)!==2) break;
      const b=chains.find(b=>b!==a&&!b.used&&!b.closed&&b.asset===a.asset&&key(b.points.at(front?-1:0))===k);
      if(!b) break;
      b.used=true;
      a.ids.push(...(b.ids??[b.osmWayId]));
      if(front) a.points.unshift(...b.points.slice(0,-1));
      else a.points.push(...b.points.slice(1));
      if(key(a.points[0])===key(a.points.at(-1))){a.closed=true;a.points.pop();break;}
    }
  }
  const result=[];
  for(const r of chains.filter(r=>!r.used)){
    const p=r.points;
    const free=i=>degree.get(key(p[i]))===2 && (r.closed || (i>0&&i<p.length-1));
    let blocked=false;
    for(let i=0;i<p.length-(r.closed?0:1);){
      const j=(i+1)%p.length,from=p[i],to=p[j];
      if(Math.hypot(from.x-to.x,from.z-to.z)>=min){i++;continue;}
      const drop=free(j)?j:free(i)?i:-1;
      blocked=drop<0||p.length<=(r.closed?3:2);
      warnings.push({from,to,kind:blocked?'blocked':'merged',way:r.osmWayId});
      if(blocked) break;
      p.splice(drop,1);
      i=Math.max(0,drop-1);
    }
    if(blocked) continue;
    for(let i=r.closed?0:1;i<p.length-(r.closed?0:1);i++){
      const a=p.at(i-1),b=p[i],c=p[(i+1)%p.length];
      const angle=Math.atan2(b.x-a.x,b.z-a.z)-Math.atan2(c.x-b.x,c.z-b.z);
      if(Math.cos(angle)<-0.9999) throw new Error('Reversing road at OSM way '+r.osmWayId);
      if(Math.cos(angle)<0.5) warnings.push({from:b,to:c,kind:'sharp',way:r.osmWayId});
    }
    result.push(r);
  }
  // A scaled divided road may put two opposite road ribbons almost on top
  // of one another. Index starts in 2-unit cells, then check both ends.
  const starts = new Map();
  const cell = x => Math.floor(x/2);
  const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
  for (const chain of result) {
    const p = chain.points;
    for (let i=0; i<p.length-(chain.closed?0:1); i++) {
      const from=p[i], to=p[(i+1)%p.length];
      const dx=to.x-from.x, dz=to.z-from.z;
      let match;
      for(let x=cell(to.x)-1;x<=cell(to.x)+1 && !match;x++)
        for(let z=cell(to.z)-1;z<=cell(to.z)+1 && !match;z++)
          match=starts.get([x,z].join(','))?.find(s=>
            s.chain!==chain && distance(s.from,to)<2 && distance(s.to,from)<2 &&
            dx*s.dx+dz*s.dz < -0.95*Math.hypot(dx,dz)*Math.hypot(s.dx,s.dz));
      if(match) warnings.push({kind:'overlap',from,to,otherFrom:match.from,otherTo:match.to,
        maxEndpointDistance:Math.max(distance(match.from,to),distance(match.to,from))});
      const k=[cell(from.x),cell(from.z)].join(',');
      if(!starts.has(k)) starts.set(k,[]);
      starts.get(k).push({from,to,dx,dz,chain});
    }
  }
  return {chains:result,warnings};
}

function makePlan(osm, raster, options) {
  const { ways, skipped } = readOsm(osm);
  if (ways.length > 500) throw new Error('Use an OSM extract with at most 500 supported roads.');
  const uses = new Map();
  for (const way of ways) for (const nodeId of new Set(way.points.map(p => p.nodeId).filter(Boolean))) {
    uses.set(nodeId, (uses.get(nodeId) ?? 0) + 1);
  }
  const shared = new Set([...uses].filter(([, count]) => count > 1).map(([nodeId]) => nodeId));
  const stats = { ...skipped, noElevation: 0, degenerate: 0, sampled: 0, importedNodes: 0 };
  const roads = [];
  for (const way of ways) {
    const expanded = expandWay(way, options.projection, raster, options.sampleSpacing, shared, stats);
    if (!expanded) {
      stats.noElevation++;
      continue;
    }
    const { shape, fixed } = expanded;
    if (shape.length < 2) {
      stats.degenerate++;
      continue;
    }
    const closed = shape.length >= 4 && Math.hypot(shape[0].x - shape.at(-1).x, shape[0].z - shape.at(-1).z) < 0.0001;
    if (closed) {
      fixed.add(Math.floor((shape.length - 1) / 3));
      fixed.add(Math.floor(2 * (shape.length - 1) / 3));
    }
    const simplified = simplify(shape, options.horizontalTolerance, options.verticalTolerance, fixed);
    const points = closed ? simplified.slice(0, -1) : simplified;
    const edges = closed ? [...points, points[0]] : points;
    if (points.length < (closed ? 3 : 2) ||
        edges.some((point, index) => index > 0 && Math.hypot(point.x - edges[index - 1].x, point.z - edges[index - 1].z) < 1)) {
      stats.degenerate++;
      continue;
    }
    stats.importedNodes += points.length;
    if (stats.importedNodes > 6000) throw new Error('Import exceeds 6,000 road nodes. Use a smaller extract or adjust simplification.');
    const sampleFlags = grades(shape, options.maxGrade);
    const nodeFlags = grades(edges, options.maxGrade);
    roads.push({
      osmWayId: way.id, name: way.name, highway: way.highway, category: way.category,
      asset: options.roadTypes[way.category] ?? null, closed, points,
      steepSamples: sampleFlags.length, steepSegments: nodeFlags.length,
      flags: [...sampleFlags.slice(0, 20), ...nodeFlags.slice(0, 20)]
    });
  }
  if (!roads.length) throw new Error('No usable roads in the selected extract and DEM coverage.');
  const geometry=roadChains(roads,options.minRoadLength);
  stats.geometry=geometry.warnings;
  stats.chains=geometry.chains.map((r,i)=>({index:i+1,asset:r.asset,from:r.points[0],to:r.points.at(-1)}));
  stats.finalSegments=geometry.chains.reduce((n,r)=>n+r.points.length-(r.closed?0:1),0);
  return { roads, stats };
}

async function image(plan) {
  const size = 800;
  const nodes = plan.roads.flatMap(road => road.points);
  const west = Math.min(...nodes.map(p => p.x));
  const east = Math.max(...nodes.map(p => p.x));
  const north = Math.min(...nodes.map(p => p.z));
  const south = Math.max(...nodes.map(p => p.z));
  const width = Math.max(east - west, south - north, 10) * 1.1;
  const center = { x: (west + east) / 2, z: (north + south) / 2 };
  const pixel = p => [size / 2 + (p.x - center.x) * size / width, size / 2 + (p.z - center.z) * size / width]
    .map(v => v.toFixed(2)).join(',');
  const line = (points, color, stroke) => '<polyline points="' + points.map(pixel).join(' ') +
    '" fill="none" stroke="' + color + '" stroke-width="' + stroke + '" stroke-linecap="round"/>';
  const roads = plan.roads.map(road => line(road.closed ? [...road.points, road.points[0]] : road.points, colors[road.category], 3));
  const flags = plan.roads.flatMap(road => road.flags.map(flag => line([flag.from, flag.to], '#fc6574', 4)));
  for(const w of plan.stats.geometry) flags.push(line([w.from,w.to],w.kind==='merged'?'#ffbd42':w.kind==='overlap'?'#b68cff':'#ff3388',7));
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="862">' +
    '<rect width="800" height="862" fill="#15222e"/>' + roads.join('') + flags.join('') +
    '<g fill="white" font-family="Arial" font-size="14">' +
    '<text x="20" y="806">Gold motorway · Blue arterial · White local · Green service · Red steep</text>' +
    '<text x="20" y="829">© OpenStreetMap contributors · ODbL · openstreetmap.org/copyright</text>' +
    '<text x="20" y="850">Extent ' + Math.round(width) + ' game units · +X right, +Z down</text></g></svg>';
  return { png: await sharp(Buffer.from(svg)).png().toBuffer(), view: { ...center, radius: width / 2 } };
}

export function registerGeoTools(tool, { work, placeRoads, sourceMap }) {
  registerWorld(tool, { work, placeRoads, sourceMap, calibration, osmDataset, dem, token, id, readInput, decode, gridFrom });
  const plans = path.join(work, 'geo-plans');
  tool('calibrate_geo_projection', 'Fit a local WGS84 to ETS2 calibration. Scale is game units per geographic meter. One anchor requires an explicit scale. Returns residual errors.', {
    calibration
  }, async args => calibrate(args.calibration));

  tool('geo_to_ets2', 'Project WGS84 points to ETS2 X/Y/Z using the same calibration as the road importer.', {
    calibration, points: z.array(location.extend({ elevation: z.number().min(-12000).max(12000).optional() })).min(1).max(500)
  }, async ({ calibration, points }) => {
    const fit = calibrate(calibration);
    return { points: points.map(point => project(point, fit.projection)), rmsError: fit.rmsError };
  });

  tool('sample_dem_height', 'Sample a WGS84 Esri ASCII grid or north-up GeoTIFF in ETS2_WORK/geo. Elevations are meters. Returns null outside coverage or for nodata.', {
    dem, points: z.array(location).min(1).max(500)
  }, async ({ dem, points }) => {
    const input = await readInput(work, dem);
    const grid = await gridFrom(input);
    return { provenance: input.provenance, points: points.map(point => ({ ...point, elevation: grid.sample(point) })) };
  });

  tool('preview_geo_import', 'Plan a road import from OSM XML or Overpass JSON in ETS2_WORK/geo. Optionally sample heights from a WGS84 DEM. Returns a PNG and a plan ID, without writing sectors.', {
    osm: osmDataset, dem: dem.optional(), calibration, roadTypes,
    horizontalTolerance: z.number().min(0.01).max(200).default(2),
    verticalTolerance: z.number().min(0.01).max(200).default(1),
    sampleSpacing: z.number().min(2).max(200).default(20),
    maxGrade: z.number().min(1).max(100).default(12),
    minRoadLength: z.number().min(1.3).max(50).default(2),
    leftSize: z.number().min(0).max(100).default(10),
    rightSize: z.number().min(0).max(100).default(10)
  }, async ({ osm, dem, calibration, ...options }) => {
    const fit = calibrate(calibration);
    const input = await readInput(work, osm);
    const heights = dem ? await readInput(work, dem) : null;
    const plan = makePlan(decode(input.bytes), heights ? await gridFrom(heights) : null, { ...options, projection: fit.projection });
    const provenance = {
      osm: { ...input.provenance, attribution: '© OpenStreetMap contributors', license: 'ODbL-1.0',
        licenseUrl: 'https://www.openstreetmap.org/copyright' },
      dem: heights?.provenance ?? null
    };
    const { png, view } = await image(plan);
    const planId = crypto.randomUUID();
    await fs.mkdir(plans, { recursive: true });
    await fs.writeFile(path.join(plans, planId + '.json'), JSON.stringify({ ...plan, provenance, fit, view, options }), { flag: 'wx' });
    const { roads, stats } = plan;
    return { value: {
      planId, view, calibration: fit, provenance, stats, roadCount: roads.length,
      unmappedCategories: [...new Set(roads.filter(road => !road.asset).map(road => road.category))],
      steepWays: roads.filter(road => road.steepSamples || road.steepSegments).length,
      sample: roads.slice(0, 50).map(({ points, flags, ...road }) => ({ ...road, nodes: points.length, gradeSample: flags.slice(0, 3) }))
    }, png };
  });

  tool('import_geo_roads', 'Write an existing geographic preview plan as a new ETS2 map draft. A plan with steep grades or incomplete data requires explicit acceptance. Multiple ways may share positions but are not automatically joined into intersections.', {
    planId: id, source: sourceMap.optional(), label: z.string().trim().min(1).max(160).optional(),
    corridorOnly: z.array(z.number().int().min(-6000).max(6000)).min(1).max(6000).optional()
      .describe('Import ONLY these 1-based stats.chains in order. Negative reverses. For verified two-way looks only. Bridges gaps up to 10 units.'),
    allowOverlap: z.boolean().default(false), allowSteep: z.boolean().default(false), allowIncomplete: z.boolean().default(false)
  }, async ({ planId, source, label, corridorOnly, allowOverlap, allowSteep, allowIncomplete }) => {
    const plan = JSON.parse(await fs.readFile(path.join(plans, planId + '.json'), 'utf8'));
    if (plan.roads.some(road => !road.asset)) throw new Error('Generate a preview with an ETS2 road token for every included category.');
    if (!allowSteep && plan.roads.some(road => road.steepSamples || road.steepSegments)) {
      throw new Error('The plan contains steep grades. Inspect the preview and use allowSteep only to keep those grades.');
    }
    if (!allowIncomplete && (plan.stats.noElevation || plan.stats.missingGeometry || plan.stats.degenerate)) {
      throw new Error('The plan skipped roads with incomplete geometry, missing DEM coverage or sub-meter segments.');
    }
    const geometry=roadChains(plan.roads,plan.options.minRoadLength);
    const {chains,warnings}=corridorOnly ? singleCorridor(geometry,corridorOnly,plan.options.minRoadLength) : geometry;
    if(!chains.length || warnings.some(w=>w.kind==='blocked')) throw new Error('Short segment between protected nodes. Adjust calibration or minimum.');
    const overlaps=warnings.filter(w=>w.kind==='overlap');
    if(!allowOverlap && overlaps.length)
      throw new Error(overlaps.length+' possible overlapping opposite segments. Review stats.geometry, adjust scale or explicitly set allowOverlap.');
    if(!allowSteep && chains.some(r=>grades(r.closed?[...r.points,r.points[0]]:r.points,plan.options.maxGrade).length))
      throw new Error('Merged road exceeds grade limit.');
    return placeRoads({
      source, label, view: plan.view,
      placements: chains.map(road => ({ kind: 'road', smooth:true, minRoadLength: plan.options.minRoadLength ?? 2, asset: road.asset, closed: road.closed, points: road.points,
        leftSize: plan.options.leftSize ?? 10, rightSize: plan.options.rightSize ?? 10 })),
      geography: { planId, corridorOnly, provenance: plan.provenance, calibration: plan.fit, options: plan.options,
        ways: plan.roads.map(({ points, flags, ...road }) => road) }
    });
  });
}
