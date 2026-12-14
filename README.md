# ETS2 Map Editor MCP

A local MCP server for Euro Truck Simulator 2 map modding on Windows. Inspect saved maps, place static models, road chains and terrain strips, and return a schematic PNG from the saved sectors. The server uses stdio and works without desktop automation.

![Example map preview with roads, terrain and a model](preview.png)

## Install

You need Windows x64, ETS2, Node.js 22.12 or newer, and the .NET 10 SDK. Map editing supports format 907 (ETS2 1.59–1.62) through TruckLib.

```powershell
git clone https://github.com/dejviiikk/ets2-map-editor-mcp.git
cd ets2-map-editor-mcp
npm ci
dotnet publish map-worker -c Release -r win-x64 --self-contained -p:PublishSingleFile=true -o map-worker-bin
```

For archive extraction, download the appropriate [SCS Game Archive Extractor](https://modding.scssoft.com/wiki/Documentation/Tools/Game_Archive_Extractor) separately. Place its executable next to `server.mjs` as `scs_extractor.exe` or set `ETS2_EXTRACTOR` to its absolute path.

## Connect Claude Code

From the clone, run this in PowerShell. Use your actual Steam library location for `ETS2_GAME`.

```powershell
$serverPath = (Resolve-Path .\server.mjs).Path
$documentsPath = [Environment]::GetFolderPath('MyDocuments')
claude mcp add --scope user --transport stdio --env "ETS2_GAME=D:\SteamLibrary\steamapps\common\Euro Truck Simulator 2" --env "ETS2_HOME=$documentsPath\Euro Truck Simulator 2" ets2 -- node $serverPath
claude mcp get ets2
```

Start a new local session and check `/mcp`. Other MCP clients can launch `node` with the absolute path to `server.mjs` over stdio and the same environment variables. Optional `ETS2_WORK` sets the working directory. It defaults to `data` within the clone.

## Use

- Start with `ets2_status`. Use `list_archives`, `extract_archive` and `extraction_status` to find and unpack game assets. Browse with `list_definition_directory` and read definitions with `read_definition`.
- Use `preview_map_area` to inspect a saved map or draft. X increases to the right, Z down, and Y is elevation.
- Use `list_map_drafts` to see completed drafts and their sectors. Supply `label` to `place_map_items` to identify a new draft.
- Use `search_model_definitions` to look up model tokens and PMD paths. Model placement always validates the variant and look against the geometry. With an extracted `def.scs`, the server can locate installed stock models automatically. Supply the archive and PMD as `metadata` for ambiguous definitions or direct archive selection. Omit `variant` or `look` to use the first available value, which is returned in the result.
- Use `place_map_items` to write a new draft. Supply an editor map or draft as the source, or omit it to start from an empty map. A terrain strip takes two points, a material token and widths in meters. Prefab placement needs matching PMD, PMG and PPD assets in the selected archive.
- Use `stage_map_in_editor` to copy a draft under a unique map name. Set `editorHome: "fast"` in both this tool and `launch_editor` for a separate, Workshop-free editor home. To test with local dependencies such as ProMods, supply the absolute path to an isolated ETS2 home or its parent instead.
- Use the editor's **Map → Recompute map** before testing in-game. Log tools prefer `editor.log.txt` and return the selected path. Use `log: "game"` to select the game log explicitly. `read_editor_log` can filter by UID and text.
- Use `export_map_sectors` with selected names from `writtenSectors` to copy only sector files. Pass extracted sector directories as `occupiedDirectories` to check overlap before writing. This checks only directories you supply. `archive_map_draft` moves completed drafts out of the active folder.

The PNG shows item positions and road segments schematically. Inspect model appearance and terrain in the official editor. To connect a single road segment to a free prefab node in your source map, use `attachTo: { uid, node }` with the prefab UID and node index from the preview. Use that node's exact position as the first point. There is no automatic routing or terrain elevation sampling.

## License

GPL-2.0. The map worker uses [TruckLib](https://github.com/sk-zk/TruckLib). ETS2 and SCS tools are distributed separately by SCS Software.

## Editing an existing map

1. Use a completed draft, or snapshot a saved standalone editor map with `import_editor_draft`.
2. Read object UIDs from `preview_map_area` or look them up exactly with `select_map_items`.
3. Use `edit_map_items` with that draft ID and a batch of operations. The tool writes a new revision and returns the SHA-256 changes by sector file.
4. `map_draft_history` returns the parent as `undoDraftId`. Preview, stage or continue editing from that ID to undo. History works across sessions and branches.
5. To update your own existing sector directory, call `prepare_sector_update` with the revision and the directory. It checks every affected sector against the parent. With `checkOnly: false`, it builds a replacement copy for review, leaving the live directory intact.

Operations include model move, absolute Y-axis rotation, scale, shadows, validated variant/look or asset replacement, and deletion of models, roads, terrain and prefabs. Road operations include type and terrain-width changes, node movement, connecting a free segment end to a free start, and attachment of a free road endpoint to a coincident prefab node. Provide a road type to bridge endpoints at different positions. Use `closed: true` on a new road chain with at least three distinct points to create a loop.

Run `npm test` after building the map worker. The Windows GitHub Actions workflow runs the sector regression without requiring an ETS2 installation. Rendering and game validation still require ETS2.

## Fast Recompute (1.2.3, Windows)

1. Build the matching worker as described above. For drafts with roads extract def.scs first.
2. Call `start_fast_recompute` with a completed standalone `draftId` to select the changed sectors recorded by the draft revision. Initial drafts select all sectors. For more than four targets, specify a batch of 1-4 explicit sector stems, e.g. `["sec-0043+0011","sec-0038+0023"]`. Optionally specify the extracted def.scs directory name in `extraction`. The server validates road type and nonempty material tokens against road_look and road_material_def in one extraction. Empty material means no explicit override. Template-side looks, PMD compatibility, missing mod assets and custom SII includes are not validated by this check.
   Status lists cache hits in `cached`. The server verifies SHA-256 hashes of the prepared sector and its eight neighbors, the map header, relevant road definition files and cached output. A full hit exports without opening ETS2. On a miss, run Recompute map and Save Map once in the isolated editor. Use `force: true` after game or mod updates. Cache files under `ETS2_WORK/recompute/cache-v1` persist until removed. Clear them only with no active jobs.

3. Poll `fast_recompute_status` with the returned `jobId`. Keep this MCP session open. Only one fast job runs at a time. The editor uses a fresh home under ETS2_WORK/recompute with Workshop disabled. The map contains the requested sectors and existing eight-way neighbors in the same draft. No other map, ProMods package, distant dependency or external neighbor is loaded. Select a self-contained area.
4. Verify the fast_ name in the editor title. Run **Map > Recompute map**, confirm, wait until complete, then **Save Map** (Ctrl+S). Avoid editing, switching maps or saving again during this operation. The server never issues a global rebuild command. It ignores the pre-rebuild autosave. The editor may warn about temporary boundaries on that autosave.
5. The exported state includes an output path. Only selected sectors go into the new export folder, including editor-generated .layer and optional .snd. Inspect before merging into a mod. The original draft and installed mods are untouched. A missing layer, unchanged base/aux/layer, extra sector, invalid final bounds or unexpected map blocks export. An already recomputed sector with identical bytes can therefore be rejected. Raw draft export lacks these checks.

Status includes elapsedMs, phaseMs, wall-clock timingsMs and editorMs from English editor.log.txt markers. Editor load time is from game startup. Waiting for user input counts toward the 60 minute timeout. A Steam relaunch can leave pid null. The launcher log contains the command, combined stdout/stderr and original process exit details. State is saved atomically in job.json. After restarting MCP call resume_fast_recompute with jobId to reconnect to a running editor. Interrupted preparation or export requires cancellation and a fresh job. cancel_fast_recompute stops monitoring without closing ETS2 or changing the draft. timeoutMs accepts 30000 to 7200000 and includes user time.

### Road and game checks

Use preview_geo_import with minRoadLength (default 2 game units after projection), leftSize and rightSize (default 10 each). Violet marks nearly opposite segments on separate chains with both corresponding endpoints less than 2 units apart in 3D. Review these potential overlaps before using `allowOverlap: true`. This check does not model actual ribbon widths. Amber marks merged edges and pink marks sharp turns over 60 degrees or blocked short edges. Inspect stats.geometry and stats.finalSegments. Only matching directed endpoints of degree two with equal road type are joined. Protected short edges block import. The worker checks horizontal length again using game coordinates, including the closing edge. Manual placements, moves and connectors have a 1.3-unit floor. Shared nodes bisect horizontal directions and use the harmonic mean of adjacent grades, flattening at crests and valleys. Near reversals are rejected. Check sharp turns visually for sufficient clearance given the road width. The default asphalt token is 0. Check custom templates separately.

Use set_player_start with a draft source and view centered near a road. The nearest eligible chord of at least five units supplies heading and position. For the stock look1 profile, automatic placement shifts 7 units to the right of travel to avoid the median. reverse flips heading. Provide both position and yawDegrees for an explicit start. Recompute the returned draft. Close the saved editor before launch_game_preview with the exported jobId. Keep the same MCP session. Preview uses -noworkshop and a fresh home with context included. Map loaded confirms loading, not driving or lane placement.

## Import roads from geographic data

1. Put a small OSM XML or Overpass JSON extract in the `geoInputDirectory` reported by `ets2_status`. JSON ways need either inline geometry or the corresponding node elements. For elevation, add a north-up, single-band GeoTIFF or Esri ASCII grid in **EPSG:4326**, with heights in meters. Provide the DEM's attribution, license and license URL.
2. Fit a calibration with `calibrate_geo_projection`. Each anchor pairs a WGS84 latitude/longitude with a known ETS2 X/Z. With two or more anchors the tool fits translation, rotation and uniform local scale and reports its residuals in game units. With one anchor supply a scale explicitly. `geo_to_ets2` uses that same calibration for individual points. The transform is local, with a 250 km radius limit around the first anchor, and is suitable for small regions. Set `verticalScale` and `elevationOffset` independently.
3. Use `preview_geo_import` with that calibration and a mapping from `motorway`, `arterial`, `local` and `service` to ETS2 road tokens available in the target map. It samples the DEM along each way, simplifies the shape in game units, and preserves shared OSM positions and significant elevation changes. The PNG colors road classes and highlights slopes above `maxGrade` (percent). The preview reports excluded or incomplete ways and returns a plan ID.
4. Use `import_geo_roads` with the plan ID. An optional source draft creates a new revision of that draft. By default unusually steep or incomplete plans are blocked. Input file hashes, attribution, calibration, settings and OSM way IDs are recorded in draft metadata and available through `map_draft_history`.

The importer prepares road chains. Shared OSM node positions do not automatically become connected ETS2 intersections. Bridges, tunnels and unsupported highway types are excluded. DEM heights apply to imported road nodes. They do not generate surrounding terrain meshes. Source attribution for OpenStreetMap is recorded as [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL 1.0.

### Divided highways at compressed scale

For a verified two-way road look, inspect `stats.chains` in a fresh geographic preview. Pass `corridorOnly` to import **only** the chosen chains in sequence. Indices start at 1. Negative indices reverse a chain. The importer joins gaps up to 10 game units and simplifies at 0.85 horizontal and 0.18 vertical units. Review every bridge across a gap. Unselected branches and intersections are excluded. Indices belong to one plan and must be checked again after changing the input. Omit this option for normal imports.

## Geographic World Builder (1.3.0)

Place an OSM XML or Overpass JSON extract in `ETS2_WORK/geo`. Include all member ways and nodes or inline geometry. Call `preview_world_import` with a surveyed anchor. This illustrative anchor places the origin at game X/Z zero.

```json
{
  "osm": {"file":"island.osm"},
  "calibration": {"anchors":[{"lat":37,"lon":-25,"x":0,"z":0}]},
  "denominator": 19,
  "spacing": 25,
  "landAsset": "0"
}
```

- Choose denominator 19 or 10. The default simplification tolerance is 0.75 game units (14.25 or 7.5 real meters). Set `toleranceMeters` to override. Use local extracts within 250 km of the anchor.
- Closed coastline, island/islet, landuse, area, natural land/water, reservoir, riverbank and multipolygon features are supported. Open coastline becomes a two-unit strip. Supply complete rings for islands. Filter unrelated multipolygons before import since unclassified relations become land. Inspect topology after simplification.
- Optional `dem` uses the road import dataset schema. Heights are sampled at strip endpoints using the calibrated vertical scale and offset. Without a DEM the ground uses the offset. Water uses absolute game Y `waterLevel` (default 0). Supply a verified `waterAsset` terrain token to import water. These surfaces have no simulated water physics.
- Inspect `world-plans/<planId>/preview.png` (pale overlay shows generated strips), transparent `outline.svg` (game X/Z viewBox), and `plan.json` (sector keys are floor(X/4000),floor(Z/4000)). The SVG preserves unsplit outlines for background artwork. It is an intermediate asset and cannot be loaded directly as an ETS2 map texture.
- Call `import_world_plan` with the returned `planId` and optionally an existing `source` as for road imports. It creates a new draft. Terrain approximates the clipped polygons with horizontal strips. Reduce `spacing` in game units for finer detail. Thin features may disappear between rows. Missing DEM samples and strips shorter than 2 or narrower than 1 require explicit `allowIncomplete: true`. Split large jobs above 20,000 strips.

### ProMods Europe 2.85 background check

Local inspection of `promods-eu-def-v285.scs/def/map_data.sii` found UI map center (66700, -24700), size (8127, 7928) real km and camera limits ±240000 on both axes. `insideProMods285Camera` checks only these camera limits. The draft and SVG leave the shared map definition and texture untouched. A replacement background would need registration against known locations on the actual texture, compositing with the active background and in-game checks at multiple zoom levels. Camera coverage alone cannot establish alignment or mod load-order compatibility.

