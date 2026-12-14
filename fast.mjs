import sync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  let fingerprint;
  const looks = new Set(), materials = new Set();
  for (const dir of dirs) {
    const world = path.join(root, dir, 'def', 'world');
    const files = await fs.readdir(world).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    const digest = createHash("sha256").update(dir);
    for (const file of files.sort().filter(n => /^road_(look|material)\..*sii$/i.test(n))) {
      const text = (await fs.readFile(path.join(world,file),'utf8')).replace(/#.*|\/\/.*/g,'');
      digest.update(JSON.stringify([file,text]));
      for (const [,token] of text.matchAll(/\broad_look\s*:\s*road\.(\w+)/g)) looks.add(token);
      for (const [,token] of text.matchAll(/\broad_material_def\s*:\s*road_mat\.(\w+)/g)) materials.add(token);
    }
    if (looks.size && materials.size) { fingerprint = digest.digest("hex"); break; }
    looks.clear();
    materials.clear();
  }
  if (!looks.size || !materials.size) throw new Error('Extract def.scs with road_look and road_material definitions first.');
  for (const {look,material} of roads) {
    if (!looks.has(look)) throw new Error('Unknown road look ' + look);
    if (material && !materials.has(material)) throw new Error('Unknown road material ' + material);
  }
  return fingerprint;
}

// Keep an independent copy. A user may move or edit an export after publication.
function cachePath(job, sector) {
  return path.join(path.dirname(job.workspace),'cache-v1',job.keys[sector]);
}

async function reuse(job,sector) {
  const dir = cachePath(job,sector);
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(dir,'manifest.json'),'utf8'));
    for (const ext of extensions) {
      if (ext==='snd' && !manifest.snd && !job.before[sector+'.snd']) continue;
      const file = sector+'.'+ext;
      const bytes = await fs.readFile(path.join(dir,file));
      if (!bytes.length || hash(bytes)!==manifest[ext]) return false;
      if (ext==='desc') descriptor(bytes,sector);
    }
    return true;
  } catch { return false; }
}

async function remember(job,sector,checks) {
  const dir = cachePath(job,sector);
  await fs.mkdir(dir,{recursive:true});
  const manifest = {};
  for (const ext of extensions) {
    const file = sector+'.'+ext;
    if (!checks.has(file)) continue;
    manifest[ext] = checks.get(file);
    await fs.copyFile(path.join(job.output,file),path.join(dir,file));
  }
  const temp = path.join(dir,job.jobId+'.tmp');
  await fs.writeFile(temp,JSON.stringify(manifest));
  await fs.rename(temp,path.join(dir,'manifest.json'));
}

async function prepare(job, draft, inspect, work, extraction) {
  const { directory, mapName, changedSectors } = await draft(job.draftId);
  if (!/^[\w-]+$/.test(mapName) || /^europe$/i.test(mapName)) throw new Error('Standalone drafts only.');
  const source = path.join(directory,mapName);
  const files = new Set(await fs.readdir(source));
  if (!job.sectors.length) {
    const targets = changedSectors ?? [...files].filter(f=>f.endsWith('.base')).map(f=>f.slice(0,-5)).filter(s=>id.test(s));
    job.sectors = [...new Set(targets)].sort();
    if (!job.sectors.length) throw new Error('No changed sectors. Specify sectors to rebuild manually.');
    if (job.sectors.length > 4) throw new Error('More than four sectors. Select up to four: '+job.sectors.join(', '));
  }
  if (!job.sectors.every(s=>id.test(s))) throw new Error('Invalid sector name.');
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
  job.terrainRepairs=result.fixes??0;
  if(job.terrainRepairs) for(const file of Object.keys(job.before))
    job.before[file]=hash(await fs.readFile(path.join(job.root,file)));
  job.context=job.loaded.filter(s=>!job.sectors.includes(s));
  job.profiles=result.profiles??[];
  job.roads = result.roads;
  const definitions = await validateRoads(work, job.roads, extraction);
  const header = hash(await fs.readFile(job.root+'.mbd'));
  job.keys = {};
  job.cached = [];
  for (const sector of job.sectors) {
    const [x,z] = coords(sector);
    const inputs = Object.entries(job.before).sort().filter(([file])=>{
      const [a,b] = coords(file.split('.')[0]);
      return Math.max(Math.abs(x-a),Math.abs(z-b)) <= 1;
    });
    job.keys[sector] = hash(JSON.stringify(['1.2.3',sector,header,definitions,inputs]));
    if (!job.force && await reuse(job,sector)) job.cached.push(sector);
  }
}

// The first save is an autosave before the rebuild. Never publish it.
export function editorProgress(activity, job) {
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
      {
        const sector=event.match(/sec[+-]\d{4}[+-]\d{4}/)?.[0];
        const terrain=job?.profiles?.find(t=>event.toLowerCase().includes(t.uid));
        const outside=terrain && job.sectors.every(s=>{
          const [x,z]=coords(s),{from:a,to:b}=terrain;
          return Math.max(a.x,b.x)+terrain.width<x*4000 || Math.min(a.x,b.x)-terrain.width>(x+1)*4000 ||
            Math.max(a.z,b.z)+terrain.width<z*4000 || Math.min(a.z,b.z)-terrain.width>(z+1)*4000;
        });
        if(job?.context?.includes(sector)||outside) (job.contextWarnings??=[]).push(event);
        else throw new Error('Invalid boundary after recompute: ' + event);
      }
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
    const hit = job.cached?.includes(s);
    const dir = hit ? cachePath(job,s) : job.root;
    const manifest = hit && JSON.parse(await fs.readFile(path.join(dir,'manifest.json'),'utf8'));
    let rewritten = hit;
    for (const ext of extensions) {
      const file = s+'.'+ext;
      if (ext === 'snd' && (hit ? !manifest.snd : !files.includes(file))) {
        if (job.before[file]) throw new Error('Missing ' + file);
        continue;
      }
      const bytes = await fs.readFile(path.join(dir,file));
      if (hit && hash(bytes)!==manifest[ext]) throw new Error('Cache changed during export.');
      if (!bytes.length) throw new Error('Empty ' + file);
      if (ext === 'desc') descriptor(bytes,s);
      checks.set(file, hash(bytes));
      if (['base','aux','layer'].includes(ext) && checks.get(file) !== job.before[file]) rewritten = true;
      await fs.writeFile(path.join(temp,file),bytes,{flag:'wx'});
    }
    if (!rewritten) throw new Error('No recomputed data detected for ' + s);
  }
  for (const [file,digest] of checks) {
    if (job.cached?.includes(file.split('.')[0])) continue;
    if (hash(await fs.readFile(path.join(job.root,file))) !== digest) throw new Error('Save changed during export.');
  }
  const output = path.join(job.workspace,'export');
  if(job.cancelled) return;
  sync.renameSync(temp,output);
  job.output = output;
  if (job.keys) for (const s of job.sectors) {
    if (!job.cached.includes(s)) await remember(job,s,checks).catch(e=>{job.cacheWarning=e.message;});
  }
}

export function registerFast(tool, { work, draft, inspect, launchEditor }) {
  const jobs = new Map();
  const tasklist = promisify(execFile);
  async function editorAlive() {
    if (process.platform !== 'win32') return true;
    const { stdout } = await tasklist('tasklist', ['/FI', 'IMAGENAME eq eurotrucks2.exe', '/FO', 'CSV', '/NH']);
    return stdout.toLowerCase().includes('eurotrucks2.exe');
  }
  function persist(job) {
    sync.mkdirSync(job.workspace,{recursive:true});
    const file=path.join(job.workspace,'job.json');
    sync.writeFileSync(file+'.tmp',JSON.stringify(job));
    sync.renameSync(file+'.tmp',file);
  }
  function restore(jobId) {
    if(jobs.has(jobId)) return jobs.get(jobId);
    const workspace=path.join(work,'recompute',jobId);
    const job=JSON.parse(sync.readFileSync(path.join(workspace,'job.json'),'utf8'));
    const mapName='fast_'+jobId.replaceAll('-','').slice(0,16);
    const home=path.join(workspace,'Euro Truck Simulator 2');
    if(job.jobId!==jobId||job.mapName!==mapName||job.workspace!==workspace||job.home!==home||
        job.root!==path.join(home,'mod','user_map','map',mapName)||!job.sectors.every(s=>id.test(s)))
      throw new Error('Invalid job state.');
    jobs.set(jobId,job);
    return job;
  }
  function status({jobId}) {
    const job = restore(jobId);
    if (!job) throw new Error('Unknown job in this server session.');
    const { before, keys, since, started, ended, ...info } = job;
    const now = ended ?? Date.now();
    return { ...info, elapsedMs: now-started, phaseMs: now-since };
  }
  function phase(job,next) {
    if(job.ended) return;
    const now = Date.now();
    job.timingsMs[job.phase] = now-job.since;
    job.since = now;
    job.phase = next;
    if (['failed','exported','cancelled'].includes(next)) job.ended = now;
    void persist(job);
  }
  async function run(job, extraction, resume=false) {
    try {
      if(!resume){
      await prepare(job,draft,inspect,work,extraction);
      if(job.ended) return;
      if (job.cached.length === job.sectors.length) {
        job.instructions = 'Verified cache hit. No editor action required.';
        phase(job,'export');
        await exportSaved(job);
        phase(job,'exported');
        return;
      }
      phase(job,'launch');
      job.launch = await launchEditor({editorHome:job.workspace,map:job.mapName,disableWorkshop:true});
      phase(job,'loading');
      }
      while (Date.now()-job.started < (job.timeoutMs ?? 3600000)) {
        if (job.cancelled) return;
        await new Promise(resolve => setTimeout(resolve,1000));
        if(job.ended) return;
        const log = await fs.readFile(path.join(job.home,'editor.log.txt'),'utf8')
          .catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
        if(job.ended) return;
        const maps = [...log.matchAll(/Map '\/map\/([^']+)\.mbd' loading started/gi)];
        if (maps.length > 1 || maps.some(m => m[1] !== job.mapName)) throw new Error('Unexpected editor map. Export blocked.');
        const error = log.match(/^.*<ERROR>.*(?:unsupported effects|terrain_mat|road_mat|road_look|road material|road look|\/material\/road\/).*$/im);
        if (error) throw new Error(error[0]);
        const activity = maps.length ? log.slice(maps.at(-1).index) : '';
        job.contextWarnings=[];
        const progress = editorProgress(activity,job);
        job.editorMs = progress.editorMs;
        if (progress.phase !== job.phase) phase(job,progress.phase);
        if (progress.saved) {
          phase(job,'export');
          await exportSaved(job);
          phase(job,'exported');
          return;
        }
        if (Date.now()-job.started>15000 && !(await editorAlive())) throw new Error('Editor process exited.');
        if (/Game shutdown|quit requested|Process manager shutdown/i.test(log)) throw new Error('Editor closed before export.');
      }
      throw new Error('Editor timeout.');
    } catch (e) { if (!job.cancelled) { job.error = e.message; phase(job,'failed'); } }
  }

  tool('start_fast_recompute','Omit sectors for changed sectors or a small initial draft. Verified cache hits skip launch. Use force to refresh. Run Map > Recompute map then Save Map in ETS2. Automatic export after save.',{
    draftId:z.string().uuid(), sectors:z.array(z.string().regex(id)).min(1).max(4).optional(), force:z.boolean().default(false),
    extraction:z.string().regex(/^def\.scs-[\w-]+$/).optional(),
    timeoutMs:z.number().int().min(30000).max(7200000).default(3600000)
  }, async ({draftId,sectors,extraction,timeoutMs,force}) => {
    if ([...jobs.values()].some(j => !j.ended)) throw new Error('A recompute is already active.');
    const jobId = randomUUID();
    const workspace = path.join(work,'recompute',jobId);
    const home = path.join(workspace,'Euro Truck Simulator 2');
    const mapName = 'fast_'+jobId.replaceAll('-','').slice(0,16);
    const root = path.join(home,'mod','user_map','map',mapName);
    const started = Date.now();
    const job = { jobId, draftId, workspace, home, mapName, root, force, sectors:[...new Set(sectors)],
      started, since:started, timeoutMs, phase:'prepare', timingsMs:{}, before:{},
      instructions:'Verify the fast_ map, run Map > Recompute map, then Save Map. Keep MCP connected.' };
    jobs.set(jobId,job);
    await persist(job);
    monitor(job,extraction,false);
    return status(job);
  });
  tool('fast_recompute_status','Read current phase, timing, validation, errors and export directory.',{jobId:z.string().uuid()},status);
  const monitoring=new Set();
  function monitor(job,extraction,resume){
    monitoring.add(job.jobId);
    void run(job,extraction,resume).finally(()=>monitoring.delete(job.jobId));
  }
  tool('resume_fast_recompute','Resume monitoring a saved editor session without launching again.',{jobId:z.string().uuid()},async ({jobId})=>{
    if([...jobs.values()].some(j=>j.jobId!==jobId&&!j.ended)) throw new Error('Another job active.');
    const job=restore(jobId);
    if(!job.ended&&!monitoring.has(jobId)){
      if(['prepare','export'].includes(job.phase)) throw new Error('Interrupted file operation. Cancel and start a fresh copy.');
      monitor(job,null,true);
    }
    return status(job);
  });
  tool('cancel_fast_recompute','Cancel monitoring and release the active job lock.',{jobId:z.string().uuid()},async ({jobId}) => {
    const job=restore(jobId);
    if (!job) throw new Error('Unknown job.');
    if (!job.ended) {job.cancelled=true;phase(job,'cancelled');await persist(job);}
    return status({jobId});
  });
}
