import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import clip from 'polygon-clipping';
import { coordinates, osmElements } from './geo-data.mjs';
import { calibrate, project, simplify } from './geo-math.mjs';

const size = 4000;
const key = p => [p.lat, p.lon].join(',');
const closed = line => key(line[0]) === key(line.at(-1));

function joinWays(lines) {
  const ends = new Map(), pending = new Set(lines);
  for (const line of lines) for (const p of [line[0], line.at(-1)]) {
    if (!ends.has(key(p))) ends.set(key(p), new Set());
    ends.get(key(p)).add(line);
  }
  const result = [];
  for (const first of pending) {
    pending.delete(first);
    const line = first.slice();
    for (let side = 0; side < 2; side++) {
      if (side) line.reverse();
      while (!closed(line)) {
        const end = key(line.at(-1));
        const next = [...ends.get(end)].find(l => pending.has(l));
        if (!next) break;
        pending.delete(next);
        const part = key(next[0]) === end ? next : next.slice().reverse();
        for (let i = 1; i < part.length; i++) line.push(part[i]);
      }
    }
    result.push(line.reverse());
  }
  return result;
}

function kind(tags = {}) {
  if (['island','islet'].includes(tags.place)) return 'island';
  if (tags.natural === 'coastline') return 'coast';
  if (tags.natural === 'water' || tags.waterway === 'riverbank' || tags.landuse === 'reservoir') return 'water';
  if (tags.area === 'yes' || tags.landuse || tags.natural === 'land') return 'land';
}

export function geometry(text, projection, tolerance) {
  const { elements, nodes } = osmElements(text);
  const ways = new Map(elements.filter(e => e.type === 'way' && e.visible !== false).map(e => [String(e.id), e]));
  const used = new Set(), coast = [], features = [];
  let budget = 200000;
  function points(way) {
    const raw = way?.geometry ?? way?.nodes?.map(id => nodes.get(String(id)));
    if (!raw || raw.length < 2 || raw.includes(undefined) || raw.includes(null)) throw Error('Incomplete OSM geometry');
    if ((budget -= raw.length) < 0) throw Error('Split extract below 200000 vertices');
    return raw.map(p => coordinates(p.lat, p.lon));
  }
  function line(raw) {
    const full = raw.map(p => project(p, projection));
    const reduced = simplify(full, tolerance, Infinity);
    return (reduced.length < (closed(raw) ? 4 : 2) ? full : reduced).map(p => [p.x,p.z]);
  }
  function polygon(type, outer, inner = []) {
    if (!outer.length || [...outer,...inner].some(r => !closed(r) || r.length < 4)) throw Error('Unclosed polygon');
    const union = rings => clip.union(...rings.map(r => [line(r)]));
    let shape = union(outer);
    if (inner.length) {
      const holes = union(inner);
      if (clip.difference(holes, shape).length) throw Error('Inner ring outside outer boundary');
      shape = clip.difference(shape, holes);
    }
    if (!shape.length) throw Error('Empty polygon');
    features.push({ type: type === 'coast' ? 'island' : type, shape });
  }
  for (const e of elements) {
    if (e.visible === false || e.tags?.type !== 'multipolygon' || e.type !== 'relation') continue;
    const type = kind(e.tags) ?? 'land';
    const outer = [], inner = [];
    for (const m of e.members) {
      if (m.type !== 'way') throw Error('Expected way members');
      used.add(String(m.ref));
      (m.role === 'inner' ? inner : outer).push(points(m.geometry ? m : ways.get(String(m.ref))));
    }
    polygon(type, joinWays(outer), joinWays(inner));
  }
  for (const [id,way] of ways) {
    const type = kind(way.tags);
    if (!type || used.has(id)) continue;
    const raw = points(way);
    if (type === 'coast') coast.push(raw);
    else if (closed(raw)) polygon(type,[raw]);
    else if (type !== 'land') throw Error('Unclosed ' + type);
  }
  for (const raw of joinWays(coast)) {
    if (closed(raw)) polygon('island',[raw]);
    else features.push({ type:'coast', line:line(raw) });
  }
  if (!features.length) throw Error('No world geometry');
  return features;
}

function bounds(points) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x,z] of points) {
    left = Math.min(left,x); top = Math.min(top,z);
    right = Math.max(right,x); bottom = Math.max(bottom,z);
  }
  return { left,top,right,bottom };
}

// Invert the local tangent projection numerically for DEM samples at strip ends.
function height(x,z,p,grid) {
  if (!grid) return p.elevationOffset;
  const point = {...p.origin};
  for (let i=0;i<5;i++) {
    const a = project(point,p);
    if (Math.hypot(x-a.x,z-a.z)<0.0001) {
      const elevation = grid.sample(point);
      return elevation == null ? null : elevation*p.verticalScale+p.elevationOffset;
    }
    const step = 0.000001;
    const b = project({...point,lon:point.lon+step},p);
    const c = project({...point,lat:point.lat+step},p);
    const det = (b.x-a.x)*(c.z-a.z)-(c.x-a.x)*(b.z-a.z);
    point.lon += step*((x-a.x)*(c.z-a.z)-(z-a.z)*(c.x-a.x))/det;
    point.lat += step*((z-a.z)*(b.x-a.x)-(x-a.x)*(b.z-a.z))/det;
    point.lon = (point.lon+540)%360-180;
  }
  throw Error('DEM projection did not converge');
}

function splitLine(line) {
  const pieces = [];
  for (let i=1;i<line.length;i++) {
    const a=line[i-1], b=line[i], cuts = new Set([0,1]);
    for (const axis of [0,1]) {
      const lo = Math.min(a[axis],b[axis]), hi = Math.max(a[axis],b[axis]);
      for (let k=(Math.floor(lo/size)+1)*size;k<hi;k+=size) cuts.add((k-a[axis])/(b[axis]-a[axis]));
    }
    const points = [...cuts].sort((a,b)=>a-b).map(t=>a.map((v,j)=>v+t*(b[j]-v)));
    for (let j=1;j<points.length;j++) pieces.push([points[j-1],points[j]]);
  }
  return pieces;
}

export function build(features,p,grid,{ spacing, landAsset, waterAsset, waterLevel }) {
  const sectors = {}, placements = [];
  let missing = 0, narrow = 0, budget = 20000000;
  function add(x,z,fragment) {
    (sectors[[x,z]] ??= []).push(fragment);
  }
  function strip(type,x,z,end,width) {
    if (end-x < 2 || width < 1) { narrow++; return; }
    const water = type === 'water';
    const points = [x,end].map(x=>({ x,z,y:water ? waterLevel : height(x,z,p,grid) }));
    if (points.some(a=>a.y === null)) { missing++; return; }
    placements.push({kind:'terrain', asset:water ? waterAsset : landAsset, points, leftSize:width/2,rightSize:width/2});
    if (placements.length > 20000) throw Error('Increase spacing or use a smaller extract');
  }
  // Even-odd scanline fill. Clip exact polygons first, then approximate them with terrain.
  function fill(type,polygon) {
    const { top,bottom } = bounds(polygon[0]);
    const rows = Math.ceil((bottom-top)/spacing), width = (bottom-top)/rows;
    for (let i=0;i<rows;i++) {
      const z = top+(i+0.5)*width, hits = [];
      for (const ring of polygon) {
        if ((budget-=ring.length)<0) throw Error('Reduce geometry or increase spacing');
        for (let j=1;j<ring.length;j++) {
          const [x1,z1]=ring[j-1], [x2,z2]=ring[j];
          if ((z1>z)!==(z2>z)) hits.push(x1+(z-z1)*(x2-x1)/(z2-z1));
        }
      }
      hits.sort((a,b)=>a-b);
      for (let j=1;j<hits.length;j+=2) {
        const length = hits[j]-hits[j-1], count = Math.ceil(length/(grid && type !== 'water' ? spacing : 250));
        for (let k=0;k<count;k++) strip(type,hits[j-1]+length*k/count,z,hits[j-1]+length*(k+1)/count,width);
      }
    }
  }
  for (const {type,line,shape} of features) {
    if (line) {
      for (const [a,b] of splitLine(line)) {
        add(...a.map((v,i)=>Math.floor((v+b[i])/(2*size))),{type,line:[a,b]});
        const length = Math.hypot(a[0]-b[0],a[1]-b[1]);
        const steps = Math.max(1,Math.ceil(length/spacing));
        for (let i=0;i<steps;i++) {
          if (length/steps<2) { narrow++; break; }
          const points = [i,i+1].map(k=>{
            const [x,z] = a.map((v,j)=>v+(b[j]-v)*k/steps);
            return {x,z,y:height(x,z,p,grid)};
          });
          if (points.some(pt=>pt.y===null)) missing++;
          else placements.push({kind:'terrain',asset:landAsset,points,leftSize:1,rightSize:1});
          if (placements.length>20000) throw Error('Too many coastal segments');
        }
      }
      continue;
    }
    for (const poly of shape) {
      const {left,right,top,bottom}=bounds(poly[0]);
      for (let i=Math.floor(left/size);i*size<right;i++) for (let j=Math.floor(top/size);j*size<bottom;j++) {
        const x=i*size,z=j*size;
        const box = [[[x,z],[x+size,z],[x+size,z+size],[x,z+size],[x,z]]];
        for (const polygon of clip.intersection(poly,box)) add(i,j,{type,polygon});
      }
    }
  }
  for (const fragments of Object.values(sectors)) {
    const layers = water => fragments.filter(f=>f.polygon && (f.type==='water')===water).map(f=>f.polygon);
    const water = layers(true), land = layers(false);
    const lakes = water.length ? clip.union(...water) : [];
    if (land.length) {
      const ground = clip.union(...land);
      for (const polygon of lakes.length ? clip.difference(ground,lakes) : ground) fill('land',polygon);
    }
    for (const polygon of lakes) fill('water',polygon);
  }
  return { sectors,placements,missing,narrow };
}

export function registerWorld(tool,{work,placeRoads,sourceMap,calibration,osmDataset,dem,token,id,readInput,decode,gridFrom}) {
  const root = path.join(work,'world-plans');
  tool('preview_world_import','Preview local OSM polygons, islands, coast and water. Save sector geometry and SVG. Water requires a terrain material token. No map changes.',{
    osm:osmDataset,dem:dem.optional(),calibration:calibration.omit({scale:true}),
    denominator:z.union([z.literal(19),z.literal(10)]).default(19),
    toleranceMeters:z.number().min(0.01).max(500).optional(),
    spacing:z.number().min(4).max(250).default(25),
    landAsset:token.default('0'),waterAsset:token.optional(),waterLevel:z.number().min(-12000).max(12000).default(0)
  },async ({osm,dem,calibration,...options})=>{
    const fit = calibrate({...calibration,scale:1/options.denominator});
    const input = await readInput(work,osm), heights = dem && await readInput(work,dem);
    options.toleranceMeters ??= options.denominator * 0.75;
    const features = geometry(decode(input.bytes),fit.projection,options.toleranceMeters/options.denominator);
    const plan = build(features,fit.projection,heights && await gridFrom(heights),options);
    const box = bounds(features.flatMap(f=>f.line ?? f.shape.flat(2)));
    const {left,right,top,bottom} = box;
    const view = { x:(left+right)/2,z:(top+bottom)/2,radius:Math.max(20,(right-left)*0.55,(bottom-top)*0.55) };
    const stroke = view.radius/400;
    const paths = features.slice().sort((a,b)=>Number(a.type==='water')-Number(b.type==='water')).map(({type,line,shape})=>{
      const d = line ? 'M'+line.join(' ') : shape.flat().map(r=>'M'+r.join(' ')+'Z').join(' ');
      const fill = line ? 'none' : type==='water' ? '#287baa' : '#89b58a';
      return '<path fill-rule="evenodd" fill="'+fill+'" stroke="#fbe8b6" stroke-width="'+stroke+'" d="'+d+'"/>';
    });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900" viewBox="'+
      [view.x-view.radius,view.z-view.radius,2*view.radius,2*view.radius].join(' ')+'">'+paths.join('')+'</svg>';
    const strips = plan.placements.map(({points:[a,b],leftSize,rightSize})=>
      '<path stroke="#fff" opacity="0.22" stroke-width="'+(leftSize+rightSize)+'" d="M'+a.x+' '+a.z+'L'+b.x+' '+b.z+'"/>');
    const preview = svg.replace('</svg>',strips.join('')+'</svg>');
    const png = await sharp(Buffer.from(preview)).flatten({background:'#16354b'}).png().toBuffer();
    const provenance = { osm:{...input.provenance,attribution:'© OpenStreetMap contributors',license:'ODbL-1.0',
      licenseUrl:'https://www.openstreetmap.org/copyright'},dem:heights?.provenance ?? null };
    const planId = crypto.randomUUID(), directory = path.join(root,planId);
    const geography = {planId,provenance,fit,options};
    await fs.mkdir(directory,{recursive:true});
    await fs.writeFile(path.join(directory,'outline.svg'),svg);
    await fs.writeFile(path.join(directory,'preview.png'),png);
    await fs.writeFile(path.join(directory,'plan.json'),JSON.stringify({...plan,view,geography}));
    return {value:{...geography,directory,view,box,sectorCount:Object.keys(plan.sectors).length,
      layers:[...new Set(features.map(f=>f.type))],terrainCount:plan.placements.length,
      missingDEM:plan.missing,skippedNarrow:plan.narrow,needsWaterAsset:plan.placements.some(p=>!p.asset),
      insideProMods285Camera:Object.values(box).every(v=>Math.abs(v)<=240000)},png};
  });
  tool('import_world_plan','Create a new draft using approximate terrain strips from a world preview. Water uses the selected terrain material.',{
    planId:id,source:sourceMap.optional(),label:z.string().max(160).optional(),allowIncomplete:z.boolean().default(false)
  },async ({planId,source,label,allowIncomplete})=>{
    const {placements,missing,narrow,view,geography} = JSON.parse(await fs.readFile(path.join(root,planId,'plan.json'),'utf8'));
    if (!placements.length || placements.some(p=>!p.asset)) throw Error('No usable strips or missing waterAsset. Revise preview.');
    if ((missing || narrow) && !allowIncomplete) throw Error('Incomplete terrain. Review missingDEM and skippedNarrow before allowing omissions.');
    return placeRoads({source,label,view,placements,geography});
  });
}
