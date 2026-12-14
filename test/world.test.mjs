import test from 'node:test';
import assert from 'node:assert/strict';
import { geometry,build } from '../world.mjs';
import { calibrate } from '../geo-math.mjs';

const p = calibrate({anchors:[{lat:0,lon:0,x:100,z:100}],scale:1/19}).projection;
const options = {spacing:10,landAsset:'0',waterAsset:'lake',waterLevel:5};
test('XML multipolygon stitches reversed members and preserves a dry hole',()=>{
  const nodes = [[0,0],[1,0],[1,1],[0,1],[.3,.3],[.7,.3],[.7,.7],[.3,.7]];
  const xml = '<osm>'+nodes.map(([x,y],i)=>'<node id="'+i+'" lon="'+x/100+'" lat="'+y/100+'"/>').join('')+
    [[0,1,2],[0,3,2],[4,5,6,7,4]].map((ids,i)=>'<way id="'+i+'">'+ids.map(id=>'<nd ref="'+id+'"/>').join('')+'</way>').join('')+
    '<relation id="9"><member type="way" ref="0" role="outer"/><member type="way" ref="1" role="outer"/>'+
    '<member type="way" ref="2" role="inner"/><tag k="type" v="multipolygon"/><tag k="natural" v="water"/></relation></osm>';
  const features = geometry(xml,p,0.5);
  assert.equal(features[0].shape[0].length,2);
  const {placements} = build(features,p,null,options);
  assert.ok(placements.length>6);
  assert.ok(placements.every(t=>t.asset==='lake' && t.points[0].y===5));
  assert.ok(!placements.some(({points:[a,b]})=>a.z>65 && a.z<75 && a.x<130 && b.x>130));
});

test('open coastline crosses a negative sector without closing',()=>{
  const text = JSON.stringify({elements:[{type:'way',id:1,tags:{natural:'coastline'},
    geometry:[{lat:0,lon:-.03},{lat:0,lon:-.02},{lat:0,lon:0}]}]});
  const features = geometry(text,p,0.5);
  assert.equal(features[0].line.length,2);
  const {sectors} = build(features,p,null,options);
  assert.deepEqual(sectors['-1,0'][0].line[1],sectors['0,0'][0].line[0]);
});
