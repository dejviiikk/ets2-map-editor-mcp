import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const view = { x: 40, z: 30, radius: 150 };
const point = (x, z) => ({ x, y: 0, z });
const road = (points, options = {}) => ({ kind: 'road', asset: 'ger1', points, ...options });

test('UID edits, sector conflicts, history and connected road loops', async () => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'ets2-mcp-test-'));
  const client = new Client({ name: 'regression', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server],
    env: { ...process.env, ETS2_WORK: work, ETS2_HOME: path.join(work, 'editor') }
  });
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  try {
    await client.connect(transport);
    const far = await call('place_map_items', { view: {x:-150000,z:93100,radius:500}, placements: [
      road([point(-150000,93100),point(-149950,93100)]),
      road([point(-171000,45000),point(-170950,45000)])
    ] });
    for (const [sector,x,z] of [['sec-0038+0023',-38,23],['sec-0043+0011',-43,11]]) {
      const bytes = await fs.readFile(path.join(work,'map-drafts',far.draftId,far.mapName,sector+'.desc'));
      assert.deepEqual([4,8,12,16].map(i=>bytes.readInt32LE(i)),[x,z,x+1,z+1].map(n=>n*1024000));
    }
    const base = await call('place_map_items', { view, placements: [
      road([point(0, 0), point(30, 0)]), road([point(50, 0), point(80, 0)]),
      { kind: 'terrain', asset: '0', points: [point(0, 20), point(50, 20)], leftSize: 10, rightSize: 12 }
    ] });
    const [first, second] = base.itemSample.filter(item => item.type === 'Road').sort((a, b) => a.points[0].x - b.points[0].x);
    const terrain = base.itemSample.find(item => item.type === 'Terrain');
    const revision = await call('edit_map_items', { draftId: base.draftId, view, edits: [
      { kind: 'moveRoadNode', endpoint: { uid: first.uid, end: 'start' }, position: point(-10, 0) },
      { kind: 'updateRoad', uid: first.uid, leftSize: 15 },
      { kind: 'connectRoads', uid: first.uid, otherUid: second.uid, asset: 'ger1' },
      { kind: 'delete', uid: terrain.uid }
    ] });
    assert.ok(revision.changedSectors.length > 0);
    const bridge = revision.itemSample.find(item => item.type === 'Road' && ![first.uid, second.uid].includes(item.uid));
    const selection = await call('select_map_items', {
      source: { kind: 'draft', id: revision.draftId }, uids: ['0x' + first.uid, second.uid, terrain.uid]
    });
    assert.deepEqual(selection.missing, [terrain.uid]);
    const updated = selection.items.find(item => item.uid === first.uid);
    const target = selection.items.find(item => item.uid === second.uid);
    assert.equal(updated.properties.leftSize, 15);
    assert.equal(updated.points[0].x, -10);
    assert.equal(bridge.properties.startUid, updated.properties.endUid);
    assert.equal(bridge.properties.endUid, target.properties.startUid);
    const original = await call('select_map_items', {
      source: { kind: 'draft', id: base.draftId }, uids: [first.uid, terrain.uid]
    });
    assert.equal(original.items.find(item => item.uid === first.uid).points[0].x, 0);
    assert.deepEqual(original.missing, []);
    assert.equal((await call('map_draft_history', { draftId: revision.draftId })).undoDraftId, base.draftId);
    await assert.rejects(call('edit_map_items', { draftId: base.draftId, view,
      edits: [{ kind: 'delete', uid: 'ffffffffffffffff' }] }), /UID/);

    const current = path.join(work, 'current');
    await fs.cp(path.join(base.directory, base.mapName), current, { recursive: true });
    const update = await call('prepare_sector_update', { draftId: revision.draftId, currentDirectory: current, checkOnly: false });
    assert.ok(update.output);
    assert.equal(update.conflicts.length, 0);
    const changed = update.files.find(file => file.before);
    await fs.appendFile(path.join(current, changed.file), 'diverged');
    const conflict = await call('prepare_sector_update', { draftId: revision.draftId, currentDirectory: current, checkOnly: false });
    assert.equal(conflict.output, null);
    assert.ok(conflict.conflicts.some(file => file.file === changed.file));

    const loop = await call('place_map_items', { view, placements: [
      road([point(0, 0), point(50, 0), point(50, 50), point(0, 50)], { closed: true })
    ] });
    assert.equal(loop.itemSample.length, 4);
    const starts = loop.itemSample.map(item => item.properties.startUid).sort();
    assert.equal(new Set(starts).size, 4);
    assert.deepEqual(starts, loop.itemSample.map(item => item.properties.endUid).sort());

    await call('stage_map_in_editor', { draftId: loop.draftId });
    const imported = await call('import_editor_draft', { map: loop.mapName });
    const snapshot = await call('select_map_items', {
      source: { kind: 'draft', id: imported.draftId }, uids: loop.addedUids
    });
    assert.equal(snapshot.items.length, 4);
  } finally {
    await client.close();
    await fs.rm(work, { recursive: true, force: true });
  }
});
