import { registerFast, preserveLayers } from './fast.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { registerGeoTools } from './geo-tools.mjs';

const coordinate = z.number().min(-8_000_000).max(8_000_000);
const point = z.object({ x: coordinate, y: coordinate, z: coordinate });
const view = z.object({ x: coordinate, z: coordinate, radius: z.number().min(5).max(50_000) });
const token = z.string().regex(/^[a-z0-9_]{1,12}$/);
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
export const editorHomeSchema = z.union([z.literal('fast'), z.string().refine(value =>
  path.isAbsolute(value) && !value.startsWith('\\\\'), 'Use fast or a local absolute directory path.')]).optional();

const gameHomeFolder = 'Euro Truck Simulator 2';

export function resolveEditorHome(editorHome, home, work) {
  if (!editorHome) return home;
  const root = editorHome === 'fast' ? path.join(work, 'editor-fast') : path.resolve(editorHome);
  return path.basename(root).toLowerCase() === gameHomeFolder.toLowerCase()
    ? root : path.join(root, gameHomeFolder);
}

const draftId = z.string().uuid();
const archiveName = z.string().regex(/^[\w.-]+\.scs$/i);
const pmdPath = z.string().regex(/^\/(?:[\w-]+\/)*[\w.-]+\.pmd$/i);
const ppdPath = z.string().regex(/^\/(?:[\w-]+\/)*[\w.-]+\.ppd$/i);
const modelSource = z.object({ archive: archiveName, modelPath: pmdPath });
const uid = z.string().regex(/^(?:0x)?[a-f\d]{1,16}$/i).transform(value =>
  value.toLowerCase().replace(/^0x/, '').padStart(16, '0'));
const endpoint = z.object({ uid, end: z.enum(['start', 'end']) });
const edits = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('moveModel'), uid, position: point }),
  z.object({ kind: z.literal('rotateModel'), uid, yawDegrees: z.number().min(-360).max(360) }),
  z.object({ kind: z.literal('delete'), uid }),
  z.object({ kind: z.literal('updateModel'), uid, asset: token.optional(), variant: token.optional(),
    look: token.optional(), metadata: modelSource.optional(), shadows: z.boolean().optional(),
    scale: z.object({ x: z.number().positive().max(100), y: z.number().positive().max(100), z: z.number().positive().max(100) }).optional() }),
  z.object({ kind: z.literal('updateRoad'), uid, asset: token.optional(),
    leftSize: z.number().min(0).max(1000).optional(), rightSize: z.number().min(0).max(1000).optional() }),
  z.object({ kind: z.literal('moveRoadNode'), endpoint, position: point }),
  z.object({ kind: z.literal('connectRoads'), uid, otherUid: uid, asset: token.optional() }),
  z.object({ kind: z.literal('attachRoad'), uid, endpoint, node: z.number().int().min(0).max(255) })
])).min(1).max(50);
const sourceMap = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('editor'), name, editorHome: editorHomeSchema }),
  z.object({ kind: z.literal('draft'), id: draftId })
]);
const placements = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model'), asset: token, position: point, variant: token.optional(),
    look: token.optional(), yawDegrees: z.number().min(-360).max(360).default(0), metadata: modelSource.optional() }),
  z.object({ kind: z.literal('prefab'), asset: token, position: point, variant: token,
    look: token, yawDegrees: z.number().min(-360).max(360).default(0),
    metadata: modelSource, descriptor: ppdPath }),
  z.object({ kind: z.literal('road'), asset: token, points: z.array(point).min(2).max(30), closed: z.boolean().optional(),
    attachTo: z.object({ uid: z.string().regex(/^[a-f\d]{1,16}$/i), node: z.number().int().min(0).max(255) }).optional() }),
  z.object({ kind: z.literal('terrain'), asset: token, points: z.tuple([point, point]),
    leftSize: z.number().min(0).max(1000), rightSize: z.number().min(0).max(1000) })
])).min(1).max(20).superRefine((items, ctx) => {
  items.forEach((item, index) => {
    if (item.kind === 'model' || item.kind === 'prefab') return;
    if (item.kind === 'road' && item.closed &&
        (item.attachTo || item.points.length < 3 || Math.hypot(
          item.points[0].x - item.points.at(-1).x, item.points[0].z - item.points.at(-1).z
        ) < 1)) {
      ctx.addIssue({ code: 'custom', path: [index, 'points'],
        message: 'A loop needs at least three points, with the last distinct from the first and no attachTo.' });
    }
    if (item.kind === 'road' && item.attachTo && item.points.length !== 2) {
      ctx.addIssue({ code: 'custom', path: [index, 'points'], message: 'A road attached to a prefab takes exactly two points.' });
    }
    if (item.points.some((p, i) => i > 0 && Math.hypot(p.x - item.points[i - 1].x, p.z - item.points[i - 1].z) < 1)) {
      ctx.addIssue({ code: 'custom', path: [index, 'points'], message: 'Keep consecutive nodes at least 1 m apart in X/Z.' });
    }
    if (item.kind === 'terrain' && item.leftSize + item.rightSize < 1) {
      ctx.addIssue({ code: 'custom', path: [index], message: 'Terrain must be at least 1 m wide.' });
    }
  });
});

function runWorker(exe, request) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { windowsHide: true, signal: AbortSignal.timeout(90_000) });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(errors.trim() || `Map worker exited with code ${code}.`));
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error('Map worker returned invalid JSON.')); }
    });
    child.stdin.end(JSON.stringify(request) + '\n');
  });
}

async function mapImage(items, { x, z, radius }) {
  const size = 800;
  const px = p => ((p.x - x + radius) * size / (radius * 2)).toFixed(2);
  const py = p => ((p.z - z + radius) * size / (radius * 2)).toFixed(2);
  const draw = item => {
    const color = item.added ? '#fbbf24' : { Road: '#8bb2c6', Terrain: '#bc9a73', Model: '#71d5ae', Prefab: '#c4a4fd' }[item.type];
    if (item.type === 'Road' || item.type === 'Terrain') {
      const points = item.points.map(p => `${px(p)},${py(p)}`).join(' ');
      return `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="${item.type === 'Terrain' ? 8 : 3}" ${item.type === 'Terrain' ? 'stroke-dasharray="6 4"' : ''}/>`;
    }
    return item.points.map(p =>
      `<circle cx="${px(p)}" cy="${py(p)}" r="${item.added ? 5 : 3}" fill="${color}"/>`
    ).join('');
  };
  const shapes = [...items].reverse().map(draw).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="850">
    <path d="M0 0h800v850H0z" fill="#121d28"/>
    <svg width="800" height="800" overflow="hidden">
      <path d="M0 200h800M0 400h800M0 600h800M200 0v800M400 0v800M600 0v800" stroke="#324758"/>
      ${shapes}
    </svg>
    <text x="16" y="819" fill="white" font-family="Arial" font-size="14">X ${x-radius} to ${x+radius}, Z ${z-radius} to ${z+radius} · +X right, +Z down</text>
    <text x="16" y="839" fill="white" font-family="Arial" font-size="14">Gold: added · Blue: roads · Dashed: terrain axis · Green: models · Purple: prefab nodes</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export function registerMapTools(tool, { here, home, work, game, launchEditor, resolveModel }) {
  const worker = path.join(here, 'map-worker-bin', 'MapWorker.exe');
  const maps = path.join(work, 'map-drafts');
  const sectorFile = /^(sec[+-]\d{4}[+-]\d{4})\.[a-z]+$/i;

  registerFast(tool, { work, draft, launchEditor, inspect: async source => {
    const report=await runWorker(worker,{source,select:[]});
    if(report.fixes){
      const temp=await fs.mkdtemp(path.join(work,'terrain-repair-'));
      const name=path.parse(source).name;
      const saved=await runWorker(worker,{source,output:temp,name,select:[]});
      if(saved.count!==report.count) throw new Error('Terrain repair changed item count.');
      const root=source.slice(0,-4);
      for(const file of await fs.readdir(path.join(temp,name))){
        if(!sectorFile.test(file)||file.endsWith('.layer')) continue;
        await fs.access(path.join(root,file));
        await fs.copyFile(path.join(temp,name,file),path.join(root,file));
      }
    }
    return report;
  } });

  tool('inspect_model', 'Read available variants, looks and bounding box size from a model PMD/PMG in a game HashFS archive.', {
    archive: archiveName, modelPath: pmdPath
  }, async ({ archive, modelPath }) => runWorker(worker, { inspect: {
    archive: path.join(game, archive), assetPath: modelPath
  } }));

  async function draft(id, includeArchived = false) {
    let directory = path.join(maps, id);
    if (includeArchived && !(await fs.access(directory).then(() => true, () => false))) {
      directory = path.join(work, 'archived-map-drafts', id);
    }
    const meta = JSON.parse(await fs.readFile(path.join(directory, 'map.json'), 'utf8'));
    return { directory, ...meta };
  }

  async function sectorHashes(directory) {
    const hashes = {};
    for (const file of await fs.readdir(directory)) {
      if (sectorFile.test(file)) {
        hashes[file] = createHash('sha256').update(await fs.readFile(path.join(directory, file))).digest('hex');
      }
    }
    return hashes;
  }

  function sectorChanges(before, after) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
      .filter(file => before[file] !== after[file])
      .map(file => ({ file, before: before[file] ?? null, after: after[file] ?? null }));
  }

  tool('list_map_drafts', 'List completed draft IDs, labels and sector names without changing map files. Optionally filter by an exact sector name, for example sec-0043+0011.', {
    sector: z.string().regex(/^sec[+-]\d{4}[+-]\d{4}$/).optional()
  }, async ({ sector }) => {
    const folders = await fs.readdir(maps, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const drafts = [];
    for (const folder of folders) {
      if (!folder.isDirectory() || !draftId.safeParse(folder.name).success) continue;
      try {
        const { directory, mapName, label, view } = await draft(folder.name);
        const files = await fs.readdir(path.join(directory, mapName));
        const sectors = [...new Set(files.map(file => sectorFile.exec(file)?.[1]).filter(Boolean))].sort();
        if (sector && !sectors.includes(sector)) continue;
        const { mtime } = await fs.stat(path.join(directory, 'map.json'));
        drafts.push({ draftId: folder.name, mapName, label: label ?? null, view, sectors, modified: mtime });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return { total: drafts.length, drafts: drafts.sort((a, b) => b.modified - a.modified) };
  });

  async function sourcePath(source) {
    if (!source) return null;
    if (source.kind === 'draft') {
      const { directory, mapName } = await draft(source.id, true);
      return path.join(directory, mapName + '.mbd');
    }
    const root = path.join(resolveEditorHome(source.editorHome, home, work), 'mod', 'user_map');
    for (const dir of [path.join(root, 'map'), root]) {
      const file = path.join(dir, source.name + '.mbd');
      if (await fs.access(file).then(() => true, () => false)) return file;
    }
    throw new Error('Saved editor map not found under mod/user_map/map or mod/user_map.');
  }

  async function preview(result, area, details = {}) {
    return {
      value: { ...details, view: area, visibleItems: result.count, drawnItems: result.items.length,
        addedUids: result.added, itemSample: result.items.slice(0, 60) },
      png: await mapImage(result.items, area)
    };
  }

  tool('preview_map_area', 'See an actual saved map as a top-down PNG and read nearby item coordinates in ETS2 world units. X grows right, Z down, Y is elevation. Road segments are drawn between their nodes.', {
    source: sourceMap, view
  }, async ({ source, view }) => preview(await runWorker(worker, { source: await sourcePath(source), view }), view));

  tool('select_map_items', 'Find supported map objects by exact UID. Returns positions, road endpoints and editable properties independent of the current view.', {
    source: sourceMap, uids: z.array(uid).min(1).max(60)
  }, async ({ source, uids }) => {
    const result = await runWorker(worker, { source: await sourcePath(source), select: uids });
    return { items: result.items, missing: uids.filter(id => !result.items.some(item => item.uid === id)) };
  });

  tool('import_editor_draft', 'Snapshot a saved standalone editor map and its sectors as an editable baseline. Save and close the map in the editor first.', {
    map: name, editorHome: editorHomeSchema, label: z.string().trim().min(1).max(160).optional()
  }, async ({ map, editorHome, label }) => {
    const source = await sourcePath({ kind: 'editor', name: map, editorHome });
    const original = path.join(path.dirname(source), map);
    const before = await sectorHashes(original);
    const header = await fs.readFile(source);
    const id = crypto.randomUUID();
    const directory = path.join(maps, id);
    const sectors = path.join(directory, map);
    await fs.mkdir(sectors, { recursive: true });
    await fs.writeFile(path.join(directory, map + '.mbd'), header, { flag: 'wx' });
    for (const [file, hash] of Object.entries(before)) {
      const bytes = await fs.readFile(path.join(original, file));
      if (createHash('sha256').update(bytes).digest('hex') !== hash) {
        throw new Error('Editor saved during import. Close the map and retry.');
      }
      await fs.writeFile(path.join(sectors, file), bytes, { flag: 'wx' });
    }
    if (!header.equals(await fs.readFile(source)) ||
        sectorChanges(before, await sectorHashes(original)).length) {
      throw new Error('Editor saved during import. Close the map and retry.');
    }
    await runWorker(worker, { source: path.join(directory, map + '.mbd'), select: [] });
    await fs.writeFile(path.join(directory, 'map.json'), JSON.stringify({ mapName: map, label }), { flag: 'wx' });
    return { draftId: id, mapName: map, directory };
  });

  tool('edit_map_items', 'Apply a batch of UID edits to an existing draft and save a new immutable revision. Returns a preview and exact sector-file changes.', {
    draftId, edits, view, label: z.string().trim().min(1).max(160).optional()
  }, async ({ draftId, edits, view, label }) => {
    const parent = await draft(draftId, true);
    const source = path.join(parent.directory, parent.mapName + '.mbd');
    const before = await sectorHashes(path.join(parent.directory, parent.mapName));
    const operations = edits.map(edit => {
      if (edit.kind !== 'updateModel') return edit;
      if ((edit.asset || edit.variant || edit.look) && !edit.metadata) {
        throw new Error('Supply archive and PMD metadata to change a model asset, variant or look.');
      }
      return edit.metadata ? { ...edit, archive: path.join(game, edit.metadata.archive),
        modelPath: edit.metadata.modelPath } : edit;
    });
    const id = crypto.randomUUID();
    const mapName = 'mcp_' + id.replaceAll('-', '').slice(0, 16);
    const directory = path.join(maps, id);
    const result = await runWorker(worker, { source, output: directory, name: mapName, view, edits: operations });
    await preserveLayers(source, path.join(directory, mapName));
    const files = sectorChanges(before, await sectorHashes(path.join(directory, mapName)));
    const changedSectors = [...new Set(files.map(entry => sectorFile.exec(entry.file)[1]))];
    const response = await preview(result, view, { draftId: id, parentDraftId: draftId, changedSectors, files });
    await fs.writeFile(path.join(directory, 'preview.png'), response.png, { flag: 'wx' });
    await fs.writeFile(path.join(directory, 'map.json'), JSON.stringify({
      mapName, label, view, parentDraftId: draftId, changedSectors, files, geography: parent.geography
    }), { flag: 'wx' });
    return response;
  });

  tool('map_draft_history', 'Show an immutable draft lineage. The first entry is current and undoDraftId is the parent to reopen for undo.', {
    draftId
  }, async ({ draftId }) => {
    const history = [];
    const seen = new Set();
    let id = draftId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const { directory, mapName, label, parentDraftId, changedSectors, geography } = await draft(id, true);
      history.push({ draftId: id, mapName, label, changedSectors, directory, geography });
      id = parentDraftId;
    }
    return { undoDraftId: history[1]?.draftId ?? null, history };
  });

  tool('prepare_sector_update', 'Build a replacement copy of a sector directory. Affected sectors must match the parent revision or be absent if new. Supply checkOnly for preflight.', {
    draftId, currentDirectory: z.string().refine(value => path.isAbsolute(value)),
    checkOnly: z.boolean().default(true)
  }, async ({ draftId, currentDirectory, checkOnly }) => {
    const revision = await draft(draftId);
    if (!revision.parentDraftId) throw new Error('Select a revision from edit_map_items.');
    const parent = await draft(revision.parentDraftId, true);
    const before = await sectorHashes(path.join(parent.directory, parent.mapName));
    const after = await sectorHashes(path.join(revision.directory, revision.mapName));
    const files = sectorChanges(before, after);
    const affected = new Set(files.map(file => sectorFile.exec(file.file)[1]));
    const current = await sectorHashes(currentDirectory);
    const conflicts = sectorChanges(before, current).filter(change => affected.has(sectorFile.exec(change.file)[1]));
    if (checkOnly || conflicts.length || !files.length) return { files, conflicts, output: null };
    const root = path.join(work, 'sector-updates');
    await fs.mkdir(root, { recursive: true });
    const output = await fs.mkdtemp(path.join(root, 'update-'));
    for (const [file, hash] of Object.entries(current)) {
      const bytes = await fs.readFile(path.join(currentDirectory, file));
      if (createHash('sha256').update(bytes).digest('hex') !== hash) {
        throw new Error('Sector files changed while making the snapshot. Retry.');
      }
      await fs.writeFile(path.join(output, file), bytes, { flag: 'wx' });
    }
    for (const change of files) {
      const target = path.join(output, change.file);
      if (change.after) await fs.copyFile(path.join(revision.directory, revision.mapName, change.file), target);
      else await fs.unlink(target);
    }
    return { files, conflicts, output };
  });

  async function placeItems({ source, view, placements, label, geography }) {
    const sourceFile = await sourcePath(source);
    const parentDraftId = source?.kind === 'draft' ? source.id : undefined;
    const parent = parentDraftId ? await draft(parentDraftId, true) : null;
    const geographicSources = geography ? [...(parent?.geography ?? []), geography] : parent?.geography;
    const before = parentDraftId ? await sectorHashes(path.join(path.dirname(sourceFile), path.parse(sourceFile).name)) : null;
    const id = crypto.randomUUID();
    const mapName = 'mcp_' + id.replaceAll('-', '').slice(0, 16);
    const directory = path.join(maps, id);
    const models = new Map();
    const verifiedPlacements = await Promise.all(placements.map(async item => {
      if (item.metadata) return {
        ...item, modelPath: item.metadata.modelPath, archive: path.join(game, item.metadata.archive)
      };
      if (item.kind !== 'model') return item;
      if (!models.has(item.asset)) models.set(item.asset, resolveModel(item.asset));
      return { ...item, ...await models.get(item.asset) };
    }));
    const result = await runWorker(worker, { source: sourceFile, output: directory, name: mapName, view, placements: verifiedPlacements });
    await preserveLayers(sourceFile, path.join(directory, mapName));
    const files = await fs.readdir(path.join(directory, mapName));
    const writtenSectors = [...new Set(files.map(file => sectorFile.exec(file)?.[1]).filter(Boolean))].sort();
    const changes = before ? sectorChanges(before, await sectorHashes(path.join(directory, mapName))) : undefined;
    const changedSectors = changes ? [...new Set(changes.map(entry => sectorFile.exec(entry.file)[1]))] : undefined;
    const response = await preview(result, view, { draftId: id, mapName, directory, writtenSectors,
      parentDraftId, changedSectors, files: changes, provenance: geography?.provenance });
    await fs.writeFile(path.join(directory, 'preview.png'), response.png, { flag: 'wx' });
    await fs.writeFile(path.join(directory, 'map.json'), JSON.stringify({ mapName, label, view,
      parentDraftId, changedSectors, geography: geographicSources }), { flag: 'wx' });
    return response;
  }

  tool('place_map_items', 'Place models, prefabs, road chains and standalone terrain in a new draft. Models always validate variant and look against game assets. Omit variant or look to use the first available value. Omit metadata to resolve the model from an extracted def.scs. Prefabs require archive, PMD and PPD.', {
    source: sourceMap.optional(), view, placements, label: z.string().trim().min(1).max(160).optional()
  }, placeItems);

  registerGeoTools(tool, { work, placeRoads: placeItems, sourceMap });
  tool('set_player_start', 'Snap start near view center or specify both position and heading.', {
    source: sourceMap, position: point.optional(), yawDegrees: z.number().min(-360).max(360).optional(), view, reverse:z.boolean().default(false)
  }, async ({ source, position, yawDegrees, view, reverse }) => {
    const sourceFile = await sourcePath(source);
    if(!position || yawDegrees===undefined) {
      const area=await runWorker(worker,{source:sourceFile,view});
      const candidates=area.items.filter(i=>i.type==='Road').map(({points:[a,b]})=>{
        const dx=b.x-a.x,dz=b.z-a.z,len=Math.hypot(dx,dz);
        const t=Math.max(.2,Math.min(.8,((view.x-a.x)*dx+(view.z-a.z)*dz)/(len*len)));
        // Default look1 includes a median. Start on the right-hand carriageway.
        const lateral=i.asset==='look1' && len>0 ? (reverse?-7:7)/len : 0;
        const pos={x:a.x+t*dx-lateral*dz,y:a.y+t*(b.y-a.y)+.4,z:a.z+t*dz+lateral*dx};
        return {pos,len,angle:Math.atan2(-dx,-dz)*180/Math.PI,dist:Math.hypot(a.x+t*dx-view.x,a.z+t*dz-view.z)};
      }).filter(c=>c.len>=5).sort((a,b)=>a.dist-b.dist);
      if(!candidates.length) throw new Error('No suitable road in view.');
      position=candidates[0].pos;
      yawDegrees ??= candidates[0].angle+(reverse?180:0);
    }
    const id = crypto.randomUUID();
    const mapName = 'mcp_' + id.replaceAll('-', '').slice(0, 16);
    const directory = path.join(maps, id);
    const result = await runWorker(worker, { source: sourceFile, output: directory, name: mapName,
      view, playerStart: { position, yawDegrees } });
    await preserveLayers(sourceFile, path.join(directory, mapName));
    await fs.writeFile(path.join(directory, 'map.json'), JSON.stringify({ mapName, view,
      parentDraftId: source.kind === 'draft' ? source.id : null }));
    return { draftId: id, mapName, directory, savedStart:result.start, position, yawDegrees, itemCount: result.count };
  });

  tool('stage_map_in_editor', 'Copy a completed draft to the ETS2 user_map/map directory under its unique name for opening in the official editor. Run Recompute map there before using it in game.', {
    draftId, editorHome: editorHomeSchema
  }, async ({ draftId, editorHome }) => {
    const { directory, mapName } = await draft(draftId);
    const target = path.join(resolveEditorHome(editorHome, home, work), 'mod', 'user_map', 'map');
    await fs.mkdir(target, { recursive: true });
    const parts = (await fs.readdir(directory)).filter(entry => entry === mapName || entry.startsWith(mapName + '.'));
    if (await Promise.all(parts.map(part => fs.access(path.join(target, part)).then(() => true, () => false)))
      .then(found => found.some(Boolean))) throw new Error('This draft name already exists in the editor directory.');
    for (const part of parts.sort((a, b) => Number(a.endsWith('.mbd')) - Number(b.endsWith('.mbd')))) {
      await fs.cp(path.join(directory, part), path.join(target, part), { recursive: true, errorOnExist: true, force: false });
    }
    return { warning: "Recompute and save before game use.", mapName, mapFile: path.join(target, mapName + '.mbd'), editorCommand: 'edit ' + mapName };
  });

  tool('export_map_sectors', 'Copy selected draft sec files into an existing or new map sector directory such as src/mod/map/europe. Reports overlap with optional extracted sector directories and refuses to overwrite output files. Set checkOnly to preview.', {
    draftId, destination: z.string().refine(value => path.isAbsolute(value), 'Use an absolute directory.'),
    sectors: z.array(z.string().regex(/^sec[+-]\d{4}[+-]\d{4}$/i)).min(1).max(100),
    occupiedDirectories: z.array(z.string().refine(value => path.isAbsolute(value))).max(30).default([]),
    checkOnly: z.boolean().default(false)
  }, async ({ draftId, destination, sectors, occupiedDirectories, checkOnly }) => {
    const { directory, mapName } = await draft(draftId);
    const root = path.join(directory, mapName);
    const wanted = new Set(sectors.map(s => s.toLowerCase()));
    const sectorOf = file => sectorFile.exec(file)?.[1].toLowerCase();
    const files = (await fs.readdir(root)).filter(file => wanted.has(sectorOf(file)));
    const missing = [...wanted].filter(sector => !files.some(file => sectorOf(file) === sector));
    if (missing.length) throw new Error('Sectors missing from draft: ' + missing.join(', '));
    const overlaps = [];
    for (const root of [destination, ...occupiedDirectories]) {
      let existing;
      try { existing = await fs.readdir(root); }
      catch (error) {
        if (root !== destination || error.code !== 'ENOENT') throw error;
        continue;
      }
      const sectors = [...new Set(existing.map(sectorOf).filter(sector => wanted.has(sector)))];
      if (sectors.length) overlaps.push({ directory: root, sectors });
    }
    if (checkOnly || overlaps.length) return { copied: false, files, overlaps };
    await fs.mkdir(destination, { recursive: true });
    for (const file of files) {
      await fs.copyFile(path.join(root, file), path.join(destination, file), 1);
    }
    return { warning: "Raw draft. Recompute and save before game use.", copied: true, files, overlaps };
  });

  tool('archive_map_draft', 'Move a completed draft out of the active drafts folder without deleting its files. Does not touch staged maps.', {
    draftId
  }, async ({ draftId }) => {
    const { directory } = await draft(draftId);
    const archive = path.join(work, 'archived-map-drafts');
    await fs.mkdir(archive, { recursive: true });
    const destination = path.join(archive, draftId);
    await fs.rename(directory, destination);
    return { draftId, destination };
  });
}
