import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { roadChains, singleCorridor } from '../geo-tools.mjs';

const p = (x,z,y=0)=>({x,y,z});
const road = (points,closed=false)=>({kind:'road',asset:'ger1',points,closed,smooth:true});
function roundTrip(t, placement) {
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'road-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  const request = {output,name:'test',view:{x:0,z:0,radius:500},placements:[placement]};
  const result = spawnSync('map-worker-bin/MapWorker.exe',[],{
    input:JSON.stringify(request)+'\n',encoding:'utf8'
  });
  assert.ifError(result.error);
  if (result.status) throw Error(result.stderr);
  return JSON.parse(result.stdout).items;
}

test('shared 3D tangent survives save, unequal spans and crest',t=>{
  const items = roundTrip(t,road([p(10,10),p(20,10,1),p(36,22,2),p(46,22,1)]));
  assert.equal(items.length,3);
  const [a,b,c] = items.sort((a,b)=>a.points[0].x-b.points[0].x).map(i=>i.properties);
  assert.equal(a.endUid,b.startUid);
  assert.deepEqual(a.endTangent,b.startTangent);
  assert.deepEqual(b.endTangent,c.startTangent);
  const {x,y,z} = b.startTangent;
  assert.ok(Math.abs(z/x-1/3)<1e-5 && x>0);
  assert.ok(Math.abs(y/Math.hypot(x,z)-1/15)<1e-5);
  assert.ok(Math.abs(c.startTangent.y)<1e-6);
});

test('loop seam shares its node and tangent after reload',t=>{
  const items = roundTrip(t,road([p(10,10),p(30,10),p(30,30),p(10,30)],true));
  assert.equal(items.length,4);
  for (const {properties:a} of items) {
    const b = items.find(i=>i.properties.startUid===a.endUid).properties;
    assert.deepEqual(a.endTangent,b.startTangent);
    assert.ok(Math.abs(Math.abs(b.startTangent.x)-Math.SQRT1_2)<1e-5);
  }
});

test('short closing edge, protected span and U-turn are rejected',t=>{
  const loop = road([p(0,0),p(10,0),p(1,1)],true);
  assert.throws(()=>roundTrip(t,{...loop,minRoadLength:2}),/shorter/);
  assert.equal(roadChains([road([p(0,0),p(1,0,10)])]).warnings[0].kind,'blocked');
  assert.throws(()=>roadChains([road([p(0,0),p(10,0),p(2,0)])]),/Reversing/);
});

test('opposing near-duplicate roads flagged only at similar elevations',()=>{
  const pair=(y,z)=>roadChains([road([p(0,0),p(10,0)]),road([p(10,z,y),p(0,z,y)])]);
  assert.equal(pair(0,0.5).warnings[0].kind,'overlap');
  assert.equal(pair(5,0.5).warnings.length,0);
  assert.equal(pair(0,4).warnings.length,0);
});

test('explicit corridor selects and reverses only requested chains',()=>{
  const geometry={chains:[road([p(0,0),p(12,0)]),road([p(25,1),p(14,1)]),road([p(50,5),p(65,5)])],warnings:[]};
  const {chains,warnings}=singleCorridor(geometry,[1,-2]);
  assert.equal(chains.length,1);
  assert.deepEqual(chains[0].points.at(-1),p(25,1));
  assert.deepEqual(warnings,[]);
  assert.throws(()=>singleCorridor(geometry,[1,3]),/gap/);
  assert.throws(()=>singleCorridor(geometry,[1,-1]),/distinct/);
});
