import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { editorHomeSchema, registerMapTools, resolveEditorHome } from './map-tools.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const game = path.resolve(process.env.ETS2_GAME ?? path.join(
  process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)',
  'Steam', 'steamapps', 'common', 'Euro Truck Simulator 2'
));
const home = path.resolve(process.env.ETS2_HOME ?? path.join(os.homedir(), 'Documents', 'Euro Truck Simulator 2'));
const work = path.resolve(process.env.ETS2_WORK ?? path.join(here, 'data'));
const extractor = process.env.ETS2_EXTRACTOR ?? path.join(here, 'scs_extractor.exe');
const exe = path.join(game, 'bin', 'win_x64', 'eurotrucks2.exe');
const server = new McpServer({ name: 'ets2-map-tools', version: '1.2.0' }, {
  instructions: 'ETS2 map modding workflow. Find asset IDs in definitions. Use preview_map_area to see saved map positions. Use place_map_items to add models and road chains in a new draft based on a saved map, then inspect the returned image and stage the draft for the official editor. The preview is schematic. Editor scripts are files for the mapper to run in the game console.'
});

function tool(name, description, inputSchema, handler) {
  server.registerTool(name, { description, inputSchema }, async input => {
    try {
      const result = await handler(input);
      if (result?.png) return { content: [
        { type: 'text', text: JSON.stringify(result.value, null, 2) },
        { type: 'image', data: result.png.toString('base64'), mimeType: 'image/png' }
      ] };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
}

async function exists(file) {
  return fs.access(file).then(() => true, () => false);
}

async function entries(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const segment = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(64);
const extractionId = z.string().regex(/^[\w.-]+\.scs-[a-zA-Z0-9]+$/i);
const jobs = new Map();
let editor;

async function start(program, args, cwd, output = 'ignore') {
  const child = spawn(program, args, {
    cwd, detached: program === exe, windowsHide: program !== exe, stdio: ['ignore', output, output]
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.on('error', reject);
  });
  child.unref();
  return child;
}

async function relativePath(root, relative, allowNew = false) {
  const parts = relative.split('/');
  if (!parts.every(part => /^[\w.-]+$/.test(part) && !['.', '..'].includes(part) && !part.endsWith('.'))) {
    throw new Error('Use a relative path with forward slashes.');
  }
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic links are unsupported.');
    } catch (error) {
      if (!allowNew || error.code !== 'ENOENT') throw error;
    }
  }
  return current;
}

function textFile(root, relative, allowNew = false) {
  if (!/\.(sii|sui|txt|mat|cfg)$/i.test(relative)) throw new Error('Expected a supported text extension.');
  return relativePath(root, relative, allowNew);
}

function definitionRoot(extraction) {
  if (!extraction) return path.join(work, 'mod-draft');
  if (jobs.has(extraction) && jobs.get(extraction).state !== 'finished') {
    throw new Error('Wait for a successful extraction before reading.');
  }
  return path.join(work, 'extracted', extraction);
}

async function findModels(root, matches) {
  const world = path.join(root, 'def', 'world');
  const results = [];
  for (const entry of await entries(world)) {
    if (!entry.isFile() || !/^model(?:\.[\w.-]+)?\.sii$/i.test(entry.name)) continue;
    const data = await fs.readFile(path.join(world, entry.name), 'utf8');
    for (const [, token, body] of data.matchAll(/\bmodel_def\s*:\s*model\.([\w]+)\s*\{([^{}]*)\}/g)) {
      const pmd = /\bmodel_desc\s*:\s*"([^"]+\.pmd)"/i.exec(body)?.[1];
      const name = /(?:^|\n)\s*name\s*:\s*"([^"]+)"/i.exec(body)?.[1];
      if (pmd && matches({ token, pmd, name })) {
        results.push({ token, pmd, name, definition: 'def/world/' + entry.name });
      }
    }
  }
  return results;
}

async function resolveModel(asset) {
  const parent = path.join(work, 'extracted');
  const extractions = (await entries(parent)).filter(entry => entry.isDirectory() && /^def\.scs-[\da-z]+$/i.test(entry.name));
  const paths = new Set();
  for (const entry of extractions) {
    if (jobs.has(entry.name) && jobs.get(entry.name).state !== 'finished') continue;
    for (const match of await findModels(path.join(parent, entry.name), model => model.token === asset)) paths.add(match.pmd);
  }
  if (paths.size !== 1) {
    throw new Error(paths.size > 1
      ? `Model ${asset} resolves to several PMD paths. Supply metadata for the intended asset.`
      : `Cannot validate model ${asset}. Extract def.scs and wait for it to finish, or supply metadata with its archive and PMD path.`);
  }
  const modelPath = [...paths][0];
  const filenames = (await entries(game)).filter(entry => entry.isFile() && /\.scs$/i.test(entry.name)).map(entry => entry.name);
  const order = ['base_share.scs', 'base.scs', 'base_map.scs', 'base_vehicle.scs'];
  const archives = [...order.filter(name => filenames.includes(name)), ...filenames.filter(name => /^dlc_/i.test(name))]
    .map(name => path.join(game, name));
  return { modelPath, archives };
}

tool('search_model_definitions', 'Search model tokens, display names and PMD paths in an extracted def archive. Returns definitions to use for inspect_model.', {
  extraction: extractionId, query: z.string().min(1).max(200)
}, async ({ extraction, query }) => {
  const needle = query.toLowerCase();
  const results = await findModels(definitionRoot(extraction), ({ token, pmd, name }) =>
    [token, pmd, name].some(value => value?.toLowerCase().includes(needle)));
  return { total: results.length, matches: results.slice(0, 60) };
});

tool('ets2_status', 'Find the configured ETS2 installation, home, extractor and work directory.', {}, async () => ({
  game, home, work, geoInputDirectory: path.join(work, 'geo'), extractor,
  gameInstalled: await exists(exe), extractorInstalled: await exists(extractor)
}));

tool('list_archives', 'List game SCS archives including base, definitions and installed DLC.', {}, async () =>
  (await entries(game)).filter(entry => entry.isFile() && /\.scs$/i.test(entry.name)).map(entry => entry.name));

tool('extract_archive', 'Start the official SCS Extractor on a game archive. Poll extraction_status before using extracted files.', {
  archive: z.string().regex(/^[\w.-]+\.scs$/i)
}, async ({ archive }) => {
  const source = path.join(game, archive);
  if (!(await exists(source))) throw new Error('Game archive missing.');
  const parent = path.join(work, 'extracted');
  await fs.mkdir(parent, { recursive: true });
  const output = await fs.mkdtemp(path.join(parent, archive + '-'));
  const log = output + '.log';
  const stream = await fs.open(log, 'wx');
  let child;
  try { child = await start(extractor, [source, output], output, stream.fd); }
  finally { await stream.close(); }
  const job = { output, log, state: 'running' };
  jobs.set(path.basename(output), job);
  const finish = (code, signal) => {
    Object.assign(job, { state: code === 0 ? 'finished' : 'failed', code, signal });
  };
  if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode);
  else child.once('exit', finish);
  return { jobId: path.basename(output), ...job };
});

tool('extraction_status', 'Check the outcome and output directory of an extraction in this session.', {
  jobId: z.string()
}, async ({ jobId }) => {
  if (!jobs.has(jobId)) throw new Error('Unknown extraction job in this session.');
  return jobs.get(jobId);
});

tool('list_definition_directory', 'Browse the root or one subdirectory of the mod draft or an extracted archive to find definitions and assets.', {
  directory: z.string().optional(), extraction: extractionId.optional(),
  offset: z.number().int().min(0).optional()
}, async ({ directory, extraction, offset = 0 }) => {
  const root = definitionRoot(extraction);
  const dir = directory ? await relativePath(root, directory) : root;
  const names = (await entries(dir)).map(entry => entry.name + (entry.isDirectory() ? '/' : '')).sort();
  return { directory: directory ?? '/', total: names.length, names: names.slice(offset, offset + 200) };
});

tool('read_definition', 'Read a UTF-8 SCS definition from the mod draft or an extracted archive. Paths are relative to that root.', {
  file: z.string(), extraction: extractionId.optional()
}, async ({ file, extraction }) => {
  const full = await textFile(definitionRoot(extraction), file);
  if ((await fs.stat(full)).size > 200_000) throw new Error('Definition exceeds 200 KB.');
  return { file, text: new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(full)) };
});

tool('write_definition', 'Create one new UTF-8 definition in the mod draft. Existing files are protected from overwrite.', {
  file: z.string(), text: z.string().max(100_000)
}, async ({ file, text }) => {
  const full = await textFile(path.join(work, 'mod-draft'), file, true);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, text, { flag: 'wx' });
  return { file: full };
});

tool('list_map_files', 'List map headers and sector files saved by the editor in mod/user_map. Optionally select a map folder and page through results.', {
  map: segment.optional(), offset: z.number().int().min(0).optional(),
  editorHome: editorHomeSchema
}, async ({ map, offset = 0, editorHome }) => {
  const root = path.join(resolveEditorHome(editorHome, home, work), 'mod', 'user_map');
  const roots = [path.join(root, 'map'), root];
  const names = [];
  for (const candidate of roots) {
    const dir = map ? path.join(candidate, map) : candidate;
    for (const entry of await entries(dir)) {
      if (candidate === root && entry.name === 'map' && !map) continue;
      names.push(path.relative(root, path.join(dir, entry.name)));
    }
  }
  names.sort();
  return { root, total: names.length, names: names.slice(offset, offset + 200) };
});

const logSchema = z.enum(['auto', 'editor', 'game']).default('auto');
async function logPath(editorHome, log) {
  const directory = resolveEditorHome(editorHome, home, work);
  const editorLog = path.join(directory, 'editor.log.txt');
  if (log === 'editor' || (log === 'auto' && await exists(editorLog))) return editorLog;
  return path.join(directory, 'game.log.txt');
}

tool('read_editor_log', 'Read editor.log.txt, with game.log.txt as fallback. Filter across the entire selected log by UID and case-insensitive text.', {
  editorHome: editorHomeSchema, log: logSchema, text: z.string().min(1).max(500).optional(),
  uid: z.string().regex(/^(?:0x)?[a-f\d]{1,16}$/i).optional()
}, async ({ editorHome, log, text, uid }) => {
  const file = await logPath(editorHome, log);
  const { mtime } = await fs.stat(file);
  const lines = [];
  let matches = 0;
  const needle = text?.toLowerCase();
  const uidPattern = uid ? new RegExp(`\\b(?:0x)?0*${uid.replace(/^0x/i, '').replace(/^0+(?=.)/, '')}\\b`, 'i') : null;
  const stream = (await fs.open(file)).readLines();
  for await (const line of stream) {
    if (needle && !line.toLowerCase().includes(needle)) continue;
    if (uidPattern && !uidPattern.test(line)) continue;
    matches += 1;
    lines.push(line);
    if (lines.length > 160) lines.shift();
  }
  return { file, modified: mtime, matches, lines };
});

tool('editor_startup_timing', 'Read startup milestones and longest timestamp gaps from an ETS2 log. Gaps show elapsed time between messages, not CPU profiles.', {
  editorHome: editorHomeSchema, log: logSchema
}, async ({ editorHome, log }) => {
  const file = await logPath(editorHome, log);
  const handle = await fs.open(file, 'r');
  let bytes;
  try {
    bytes = Buffer.alloc(2_000_000);
    const { bytesRead } = await handle.read(bytes);
    bytes = bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
  const events = [];
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const match = /^(\d+):(\d+):(\d+\.\d+)\s+: (.*)$/.exec(line);
    if (!match) continue;
    const [, hours, minutes, seconds, message] = match;
    events.push({ seconds: +hours * 3600 + +minutes * 60 + +seconds, message });
  }
  const gaps = events.slice(1).map((after, index) => {
    const before = events[index];
    return { seconds: +(after.seconds - before.seconds).toFixed(3), before, after };
  });
  return {
    file,
    milestones: events.filter(event => /selected rendering device|active \d+ mods|map load|map editor|\[sector\]/i.test(event.message)).slice(0, 25),
    longestGaps: gaps.filter(gap => gap.seconds >= 1).sort((a, b) => b.seconds - a.seconds).slice(0, 8)
  };
});

tool('launch_editor', 'Open ETS2 Map Editor. Set map to europe for -edit europe. Set editorHome to fast or an isolated home whose mod folder contains only the packages needed. Use forceMods only in that isolated home.', {
  map: segment.optional(), disableWorkshop: z.boolean().optional(), editorHome: editorHomeSchema,
  forceMods: z.boolean().optional()
}, async ({ map, disableWorkshop, editorHome, forceMods }) => {
  if (editor && editor.exitCode === null && editor.signalCode === null) throw new Error('An editor process is already open from this session.');
  const args = ['-edit'];
  if (map) args.push(map);
  const selectedHome = resolveEditorHome(editorHome, home, work);
  if (forceMods && (!editorHome || selectedHome.toLowerCase() === path.resolve(home).toLowerCase())) {
    throw new Error('Use forceMods only with a separate editor home.');
  }
  if (editorHome) {
    if (editorHome === 'fast') await fs.mkdir(selectedHome, { recursive: true });
    else if (!(await fs.stat(selectedHome)).isDirectory()) throw new Error('Editor home must be a directory.');
    args.push('-homedir', path.dirname(selectedHome), '-nointro');
  }
  if (disableWorkshop ?? Boolean(editorHome)) args.push('-noworkshop');
  if (forceMods) args.push('-force_mods');
  args.push('-unlimitedlog');
  editor = await start(exe, args, path.dirname(exe));
  const launched = editor;
  await new Promise(resolve => setTimeout(resolve, 1500));
  if (launched.exitCode !== null || launched.signalCode !== null) {
    throw new Error(`ETS2 exited during launch (code ${launched.exitCode}, signal ${launched.signalCode}). Check Steam and the isolated editor log.`);
  }
  return { pid: editor.pid, args, home: selectedHome, state: 'started', verifyWith: 'editor_startup_timing' };
});

tool('prepare_editor_script', 'Generate a command script for the ETS2 in-game console. The mapper must run the returned exec command. Build checks map items; save writes the current map; text exports debug data.', {
  commands: z.array(z.enum(['edit_build', 'edit_save', 'edit_save_text'])).min(1).max(3),
  editorHome: editorHomeSchema
}, async ({ commands, editorHome }) => {
  const name = `mcp-editor-${crypto.randomUUID()}.txt`;
  const file = path.join(resolveEditorHome(editorHome, home, work), name);
  await fs.writeFile(file, commands.join('\r\n') + '\r\n', { flag: 'wx' });
  return { file, consoleCommand: 'exec /home/' + name };
});

registerMapTools(tool, { here, home, work, game, resolveModel });
await server.connect(new StdioServerTransport());
