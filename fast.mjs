import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

const id = /^sec([+-]\d{4})([+-]\d{4})$/;
const extensions = ['base', 'aux', 'data', 'snd', 'desc', 'layer'];
const coords = name => id.exec(name).slice(1).map(Number);
const hash = data => createHash('sha256').update(data).digest('hex');

export async function preserveLayers(source, output) {
  if (!source) return;
  const root = source.slice(0, -4);
  const old = new Set(await fs.readdir(root));
  for (const file of await fs.readdir(output)) {
    const layer = file.replace(/\.base$/, '.layer');
    if (layer !== file && old.has(layer)) await fs.copyFile(path.join(root, layer), path.join(output, layer));
  }
}

export function descriptor(bytes, sector, repair = false) {
  if (bytes.length !== 40 || bytes.readInt32LE() !== 3) throw new Error('Unsupported descriptor ' + sector);
  const [x,z] = coords(sector);
  const unit = 4000 * 256;
  const box = [x,z,x+1,z+1].map(n => n * unit);
  const old = box.map((_,i) => bytes.readInt32LE(4+i*4));
  if (repair && old.join() === [0,0,unit,unit].join()) {
    box.forEach((v,i) => bytes.writeInt32LE(v, 4+i*4));
  } else if (old.some((v,i) => i < 2 ? v > box[i] : v < box[i])) {
    throw new Error('Invalid sector bounds ' + sector);
  }
  return bytes;
}

export async function validateRoads(work, roads, extraction) {
  if (!roads.length) return;
  const root = path.join(work, 'extracted');
  const dirs = extraction ? [extraction] : (await fs.readdir(root)).filter(n => /^def\.scs-\w+$/.test(n));
  const looks = new Set(), materials = new Set();
  for (const dir of dirs) {
    const world = path.join(root, dir, 'def', 'world');
    const files = await fs.readdir(world).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    for (const file of files.filter(n => /^road_(look|material)\..*sii$/i.test(n))) {
      const text = (await fs.readFile(path.join(world,file),'utf8')).replace(/#.*|\/\/.*/g,'');
      for (const [,token] of text.matchAll(/\broad_look\s*:\s*road\.(\w+)/g)) looks.add(token);
      for (const [,token] of text.matchAll(/\broad_material_def\s*:\s*road_mat\.(\w+)/g)) materials.add(token);
    }
    if (looks.size && materials.size) break;
    looks.clear();
    materials.clear();
  }
  if (!looks.size || !materials.size) throw new Error('Extract def.scs with road_look and road_material definitions first.');
  for (const {look,material} of roads) {
    if (!looks.has(look)) throw new Error('Unknown road look ' + look);
    if (material && !materials.has(material)) throw new Error('Unknown road material ' + material);
  }
}

async function prepare(job, draft, inspect, work, extraction) {
  const { directory, mapName } = await draft(job.draftId);
  if (!/^[\w-]+$/.test(mapName) || /^europe$/i.test(mapName)) throw new Error('Standalone drafts only.');
  const source = path.join(directory,mapName);
  const files = new Set(await fs.readdir(source));
  const wanted = job.sectors.map(coords);
  for (const s of job.sectors) if (!files.has(s+'.base')) throw new Error('Missing sector ' + s);
  job.loaded = [...files].filter(f => f.endsWith('.base')).map(f => f.slice(0,-5)).filter(s => {
    if (!id.test(s)) return false;
    const [x,z] = coords(s);
    return wanted.some(([a,b]) => Math.max(Math.abs(x-a), Math.abs(z-b)) <= 1);
  });
  if (job.loaded.length > 36) throw new Error('Too many sectors.');
  await fs.mkdir(job.root, {recursive:true});
  for (const s of job.loaded) {
    for (const ext of extensions) {
      const file = s+'.'+ext;
      if (!files.has(file) && ['layer','snd'].includes(ext)) continue;
      const bytes = await fs.readFile(path.join(source,file));
      if (ext === 'desc') descriptor(bytes,s,true);
      await fs.writeFile(path.join(job.root,file),bytes,{flag:'wx'});
      job.before[file] = hash(bytes);
    }
  }
  await fs.copyFile(source+'.mbd',job.root+'.mbd',1);
  const result = await inspect(job.root+'.mbd');
  job.roads = result.roads;
  await validateRoads(work, job.roads, extraction);
}

// The first save is an autosave before the rebuild. Never publish it.
export function editorProgress(activity) {
  const editorMs = {};
  const time = stamp => stamp.split(':').reduce((n,v) => n*60+Number(v),0)*1000;
  let phase = 'loading', start, saved = false, success = false;
  for (const line of activity.split('\n')) {
    const m = /^(\d+:\d+:\d+\.\d+) : (.*)/.exec(line);
    if (!m) continue;
    const [,stamp,event] = m;
    if (event.startsWith('Map loaded')) {
      phase = 'waitingForRecompute';
      editorMs.fromStartupToLoad = Math.round(time(stamp));
    } else if (event.startsWith('Rebuilding whole map') && phase !== 'loading') {
      phase = 'recomputing';
      start = time(stamp);
      saved = success = false;
    } else if (event.startsWith('Rebuild done') && phase === 'recomputing') {
      editorMs.recompute = Math.round(time(stamp)-start);
      phase = 'waitingForSave';
    } else if (phase === 'waitingForSave' || phase === 'saving') {
      if (/Check map |Sector distro:/.test(event)) {
        phase = 'saving';
        success = saved = false;
      }
      if (/Excessive sector boundary|Item outside sector boundary/.test(event))
        throw new Error('Invalid boundary after recompute: ' + event);
      if (/Map successfull?y saved/.test(event)) success = true;
      const duration = /Map save (\d+)ms/.exec(event);
      if (success && duration) {
        editorMs.save = Number(duration[1]);
        saved = true;
      }
    }
  }
  return {phase,editorMs,saved};
}

export async function exportSaved(job) {
  const files = await fs.readdir(job.root);
  if (files.some(f => f.endsWith('.base') && !job.loaded.includes(f.slice(0,-5))))
    throw new Error('Unexpected sector after save. Inspect boundary changes.');
  const temp = job.workspace + '/pending';
  await fs.mkdir(temp);
  const checks = new Map();
  for (const s of job.sectors) {
    let rewritten = false;
    for (const ext of extensions) {
      const file = s+'.'+ext;
      if (ext === 'snd' && !files.includes(file)) continue;
      const bytes = await fs.readFile(path.join(job.root,file));
      if (!bytes.length) throw new Error('Empty ' + file);
      if (ext === 'desc') descriptor(bytes,s);
      checks.set(file, hash(bytes));
      if (['base','aux','layer'].includes(ext) && checks.get(file) !== job.before[file]) rewritten = true;
      await fs.writeFile(path.join(temp,file),bytes,{flag:'wx'});
    }
    if (!rewritten) throw new Error('No recomputed data detected for ' + s);
  }
  for (const [file,digest] of checks) {
    if (hash(await fs.readFile(path.join(job.root,file))) !== digest) throw new Error('Save changed during export.');
  }
  const output = path.join(job.workspace,'export');
  await fs.rename(temp,output);
  job.output = output;
}

export function registerFast(tool, { work, draft, inspect, launchEditor }) {
  const jobs = new Map();
  function status({jobId}) {
    const job = jobs.get(jobId);
    if (!job) throw new Error('Unknown job in this server session.');
    const { before, since, started, ended, ...info } = job;
    const now = ended ?? Date.now();
    return { ...info, elapsedMs: now-started, phaseMs: now-since };
  }
  function phase(job,next) {
    const now = Date.now();
    job.timingsMs[job.phase] = now-job.since;
    job.since = now;
    job.phase = next;
    if (['failed','exported'].includes(next)) job.ended = now;
  }
  async function run(job, extraction) {
    try {
      await prepare(job,draft,inspect,work,extraction);
      phase(job,'launch');
      job.launch = await launchEditor({editorHome:job.workspace,map:job.mapName,disableWorkshop:true});
      phase(job,'loading');
      while (Date.now()-job.started < 3600000) {
        await new Promise(resolve => setTimeout(resolve,1000));
        const log = await fs.readFile(path.join(job.home,'editor.log.txt'),'utf8')
          .catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
        const maps = [...log.matchAll(/Map '\/map\/([^']+)\.mbd' loading started/gi)];
        if (maps.length > 1 || maps.some(m => m[1] !== job.mapName)) throw new Error('Unexpected editor map. Export blocked.');
        const error = log.match(/^.*<ERROR>.*(?:road_mat|road_look|road material|road look|\/material\/road\/).*$/im);
        if (error) throw new Error(error[0]);
        const activity = maps.length ? log.slice(maps.at(-1).index) : '';
        const progress = editorProgress(activity);
        job.editorMs = progress.editorMs;
        if (progress.phase !== job.phase) phase(job,progress.phase);
        if (progress.saved) {
          phase(job,'export');
          await exportSaved(job);
          phase(job,'exported');
          return;
        }
        if (/Game shutdown|quit requested|Process manager shutdown/i.test(log)) throw new Error('Editor closed before export.');
      }
      throw new Error('Editor timeout after 60 minutes.');
    } catch (e) { job.error = e.message; phase(job,'failed'); }
  }

  tool('start_fast_recompute','Launch only selected draft sectors and adjacent context. Run Map > Recompute map then Save Map in ETS2. Automatic export after save.',{
    draftId:z.string().uuid(), sectors:z.array(z.string().regex(id)).min(1).max(4),
    extraction:z.string().regex(/^def\.scs-[\w-]+$/).optional()
  }, async ({draftId,sectors,extraction}) => {
    if ([...jobs.values()].some(j => !j.ended)) throw new Error('A recompute is already active.');
    const jobId = randomUUID();
    const workspace = path.join(work,'recompute',jobId);
    const home = path.join(workspace,'Euro Truck Simulator 2');
    const mapName = 'fast_'+jobId.replaceAll('-','').slice(0,16);
    const root = path.join(home,'mod','user_map','map',mapName);
    const started = Date.now();
    const job = { jobId, draftId, workspace, home, mapName, root, sectors:[...new Set(sectors)],
      started, since:started, phase:'prepare', timingsMs:{}, before:{},
      instructions:'Verify the fast_ map, run Map > Recompute map, then Save Map. Keep MCP connected.' };
    jobs.set(jobId,job);
    void run(job,extraction);
    return status(job);
  });
  tool('fast_recompute_status','Read current phase, timing, validation, errors and export directory.',{jobId:z.string().uuid()},status);
}
