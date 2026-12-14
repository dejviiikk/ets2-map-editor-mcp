import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeArrayBuffer } from 'geotiff';
import { calibrate, localMeters, project, simplify } from '../geo-math.mjs';
import { readOsm, readDem } from '../geo-data.mjs';

const coordinates = { lat: 37, lon: -25 };
const calibration = { anchors: [{ ...coordinates, x: -170000, z: 46000 }], scale: 1 };
const dem = {
  file: 'sample.asc', attribution: 'Synthetic test raster', license: 'CC0-1.0',
  licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/'
};
const raster = 'ncols 3\nnrows 3\nxllcorner -25.0015\nyllcorner 36.9985\ncellsize 0.001\nNODATA_value -9999\n' +
  '0 100 200\n0 100 200\n-9999 100 200\n';
const osm = {
  elements: [
    { type: 'node', id: 1, lat: 37, lon: -25.001 },
    { type: 'node', id: 2, lat: 37, lon: -25 },
    { type: 'node', id: 3, lat: 37, lon: -24.999 },
    { type: 'way', id: 10, nodes: [1, 2, 3], tags: { highway: 'primary', name: 'Test road' } }
  ]
};

test('local calibration fits rotation and scale, DEM reads north-first', () => {
  const second = { lat: 37.001, lon: -24.999 };
  const delta = localMeters(second, coordinates);
  const fit = calibrate({ anchors: [
    { ...coordinates, x: 100, z: 500 },
    { ...second, x: 100 - 0.25 * delta.z, z: 500 + 0.25 * delta.x }
  ], elevationOffset: -10, verticalScale: 0.5 });
  assert.ok(Math.abs(fit.rotationDegrees - 90) < 1e-8);
  assert.ok(Math.abs(fit.gameUnitsPerMeter - 0.25) < 1e-8);
  assert.ok(fit.rmsError < 1e-8);
  assert.equal(project({ ...second, elevation: 80 }, fit.projection).y, 30);
  const grid = readDem(raster);
  assert.equal(grid.sample({ lat: 37, lon: -25 }), 100);
  assert.equal(grid.sample({ lat: 36.999, lon: -25.001 }), null);
  assert.equal(grid.sample({ lat: 36, lon: -25 }), null);
  const points = [0, 5, 10].map((x, i) => ({ x, z: 0, y: i === 1 ? 20 : 0 }));
  assert.equal(simplify(points, 2, 1).length, 3);
  assert.equal(simplify(points, 2, 25).length, 2);
  assert.equal(simplify(points, 2, 25, new Set([1])).length, 3);
  const xml = '<osm version="0.6"><node id="1" lat="37" lon="-25"/><node id="2" lat="37" lon="-24.99"/>' +
    '<way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/></way></osm>';
  assert.equal(readOsm(xml).ways[0].category, 'local');
  assert.throws(() => readOsm('<!DOCTYPE osm><osm/>'), /DOCTYPE/);
});

test('geographic MCP preview, slope guard, and attributed sector import', async () => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'ets2-geo-test-'));
  const client = new Client({ name: 'geo-regression', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))],
    env: { ...process.env, ETS2_WORK: work, ETS2_HOME: path.join(work, 'editor') }
  });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const value = result => {
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    await fs.mkdir(path.join(work, 'geo'));
    await fs.writeFile(path.join(work, 'geo', 'sample.json'), JSON.stringify(osm));
    await fs.writeFile(path.join(work, 'geo', dem.file), raster);
    const tiff = writeArrayBuffer(new Uint16Array([10, 20, 30, 40]), {
      width: 2, height: 2, BitsPerSample: [16], SamplesPerPixel: 1,
      ModelPixelScale: [0.001, 0.001, 0], ModelTiepoint: [0, 0, 0, -25.0015, 37.0005, 0],
      GeographicTypeGeoKey: 4326, GTRasterTypeGeoKey: 1, GTModelTypeGeoKey: 2
    });
    await fs.writeFile(path.join(work, 'geo', 'sample.tif'), Buffer.from(tiff));
    await client.connect(transport);
    const geometry = [[-1,-1],[1,-1],[1,1],[-1,1],[-1,-1]].map(([x,y])=>({lat:37+y*0.0007,lon:-25+x*0.0007}));
    await fs.writeFile(path.join(work,'geo','island.json'),JSON.stringify({
      elements:[{type:'way',id:1,tags:{natural:'coastline'},geometry}]
    }));
    const world = value(await call('preview_world_import',{
      osm:{file:'island.json'}, calibration:{anchors:[{...coordinates,x:0,z:0}]}, denominator:10,dem,spacing:5
    }));
    assert.equal(world.sectorCount,4);
    assert.deepEqual(world.layers,['island']);
    const plan = JSON.parse(await fs.readFile(path.join(world.directory,'plan.json')));
    assert.ok(plan.placements.some(p=>p.points[0].y!==p.points[1].y));
    assert.ok(world.missingDEM>0);
    assert.ok((await call('import_world_plan',{planId:world.planId})).isError);
    const height = value(await call('sample_dem_height', { dem, points: [coordinates] }));
    assert.equal(height.points[0].elevation, 100);
    const tiffHeight = value(await call('sample_dem_height', {
      dem: { ...dem, file: 'sample.tif' }, points: [coordinates, { lat: 36.999, lon: -25 }]
    }));
    assert.deepEqual(tiffHeight.points.map(p => p.elevation), [20, 40]);
    const projected = value(await call('geo_to_ets2', { calibration, points: [{ ...coordinates, elevation: 100 }] }));
    assert.deepEqual(projected.points[0], { x: -170000, y: 100, z: 46000 });
    const result = await call('preview_geo_import', {
      osm: { file: 'sample.json' }, dem, calibration, roadTypes: { arterial: 'ger1' }, maxGrade: 12
    });
    const preview = value(result);
    assert.equal(result.content[1].mimeType, 'image/png');
    assert.equal(preview.roadCount, 1);
    assert.equal(preview.sample[0].category, 'arterial');
    assert.ok(preview.stats.sampled > preview.stats.importedNodes);
    assert.equal(preview.steepWays, 1);
    await assert.rejects(fs.stat(path.join(work, 'map-drafts')), { code: 'ENOENT' });
    const terrain = value(await call('import_world_plan',{planId:world.planId,allowIncomplete:true}));
    assert.equal(terrain.writtenSectors.length,3);
    const denied = await call('import_geo_roads', { planId: preview.planId });
    assert.ok(denied.isError);
    assert.match(denied.content[0].text, /steep grades/);
    const saved = value(await call('import_geo_roads', { planId: preview.planId, allowSteep: true }));
    assert.ok(saved.writtenSectors.includes('sec-0043+0011'));
    assert.equal(saved.itemSample[0].asset, 'ger1');
    assert.ok(saved.itemSample.some(item => item.points.some(p => p.y > 190)));
    const history = value(await call('map_draft_history', { draftId: saved.draftId }));
    const [entry] = history.history[0].geography;
    assert.equal(entry.provenance.osm.license, 'ODbL-1.0');
    assert.equal(entry.provenance.dem.attribution, dem.attribution);
    assert.match(entry.provenance.dem.sha256, /^[0-9a-f]{64}$/);
  } finally {
    await client.close();
    await fs.rm(work, { recursive: true, force: true });
  }
});
