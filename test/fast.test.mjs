import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { editorProgress, registerFast, validateRoads, preserveLayers } from '../fast.mjs';

const load = "00:00:01.000 : Map '/map/test.mbd' loading started ....\n00:00:02.000 : Map loaded\n";
const rebuild = "00:01:34.306 : Rebuilding whole map. Please wait....\n00:01:34.936 : Rebuild done.\n";
const save = "00:01:45.207 : Sector distro: 0ms\n00:01:45.255 : Map successfuly saved ....\n00:01:45.369 : Map save 494ms\n";

test('pre-rebuild autosave cannot publish sectors', () => {
  assert.equal(editorProgress(load+save+rebuild).saved,false);
  assert.equal(editorProgress(load+save).saved,false);
  assert.equal(editorProgress(load+rebuild+save).saved,true);
  assert.deepEqual(editorProgress(load+rebuild+save).editorMs,{fromStartupToLoad:2000,recompute:630,save:494});
  assert.throws(()=>editorProgress(load+rebuild+'00:01:45.000 : Excessive sector boundary'));
});

async function temp(t) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(),'fast-test-'));
  t.after(()=>fs.rm(work,{recursive:true,force:true}));
  return work;
}

test('look and material must resolve in the same extraction',async t=>{
  const work=await temp(t);
  const world=path.join(work,'extracted','def.scs-test','def','world');
  await fs.mkdir(world,{recursive:true});
  await fs.writeFile(path.join(world,'road_look.template.sii'),'road_look : road.ger1\n# road_look : road.fake');
  await fs.writeFile(path.join(world,'road_material.sii'),'road_material_def : road_mat.0');
  await validateRoads(work,[{look:'ger1',material:'0'}]);
  await assert.rejects(validateRoads(work,[{look:'fake'}]),/look/);
  await assert.rejects(validateRoads(work,[{look:'ger1',material:'5'}]),/material/);
});

test('isolated draft includes diagonal context, exports target only and blocks europe',async t=>{
  const work=await temp(t);
  const target='sec-0038+0023', near='sec-0037+0022', far='sec-0043+0011';
  const src=path.join(work,'test');
  await fs.mkdir(src);
  await fs.writeFile(src+'.mbd','header');
  const desc=Buffer.alloc(40);
  desc.writeInt32LE(3);
  desc.writeInt32LE(1024000,12);
  desc.writeInt32LE(1024000,16);
  for(const s of [target,near,far]) {
    for(const e of ['base','aux','data','layer','desc'])
      await fs.writeFile(path.join(src,s+'.'+e),e==='desc'?desc:e);
  }
  const revision=path.join(work,'revision');
  await fs.mkdir(revision);
  await fs.writeFile(path.join(revision,target+'.base'),'base');
  await preserveLayers(src+'.mbd',revision);
  assert.equal(await fs.readFile(path.join(revision,target+'.layer'),'utf8'),'layer');
  const tools={};
  registerFast((n,d,s,h)=>tools[n]=h,{work,draft:async mapName=>({directory:work,mapName}),
    inspect:async()=>({roads:[]}),launchEditor:async({editorHome,map})=>{
      const home=path.join(editorHome,'Euro Truck Simulator 2');
      const root=path.join(home,'mod','user_map','map',map);
      await fs.writeFile(path.join(root,target+'.layer'),'new');
      await fs.writeFile(path.join(home,'editor.log.txt'),load.replace('test',map)+save+rebuild+save);
      return {};
    }});
  async function run(draftId){
    let j=await tools.start_fast_recompute({draftId,sectors:[target]});
    for(let i=0;i<100 && !['exported','failed'].includes(j.phase);i++){
      await new Promise(r=>setTimeout(r,50));
      j=tools.fast_recompute_status(j);
    }
    return j;
  }
  assert.match((await run('europe')).error,/Standalone/);
  const j=await run('test');
  assert.equal(j.phase,'exported',j.error);
  assert.deepEqual(j.loaded.sort(),[near,target].sort());
  assert.equal((await fs.readdir(j.output)).length,5);
  assert.equal(await fs.readFile(path.join(j.output,target+'.layer'),'utf8'),'new');
  assert.deepEqual(await fs.readFile(path.join(src,target+'.desc')),desc);
});