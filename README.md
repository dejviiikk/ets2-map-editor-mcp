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
- Use `place_map_items` to write a new draft. Supply an editor map or draft as the source, or omit it to start from an empty map. A terrain strip takes two points, a material token and its widths in meters on either side of the axis.
- Use `stage_map_in_editor` to copy a draft under a unique map name. Set `editorHome: "fast"` in both this tool and `launch_editor` for a separate, Workshop-free editor home. To test with local dependencies such as ProMods, supply the absolute path to an isolated ETS2 home or its parent instead.
- Use the editor's **Map → Recompute map** before testing the result in-game. Check logs with `read_editor_log` or `editor_startup_timing`, passing the same editor home.

The PNG shows item positions and road segments schematically. Inspect model appearance and terrain in the official editor. Prefab nodes can be previewed. Placement currently covers static models, road chains and terrain strips. New road chains do not automatically attach to existing roads.

## License

GPL-2.0. The map worker uses [TruckLib](https://github.com/sk-zk/TruckLib). ETS2 and SCS tools are distributed separately by SCS Software.
