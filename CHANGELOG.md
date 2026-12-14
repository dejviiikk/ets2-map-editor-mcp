# 1.3.0 | Geographic World Builder

- Preview OSM coasts, polygons, islands and water at 1:19 or 1:10, export SVG outlines and sector fragments, and create terrain drafts with optional DEM sampling.
- Check preview bounds against the ProMods Europe 2.85 camera limits.

# 1.2.3 | Road Geometry & Reliability

- Flag opposing ribbons and support explicit corridorOnly chain selection for two-way roads.
- Align shared 3D tangents on open and closed chains and refresh them after road edits (#8).
- Validate horizontal lengths and reject reversals. Test geometry after a TruckLib save and reload.
- Select changed sectors automatically and reuse verified per-sector exports. Support forced refresh and cached preview.

# 1.2.2 | Fast Recompute and road fixes

- Persist job state, resume monitoring, cancel and detect process exit (#4).
- Report context separately and repair the profile0 brush material mix-up in isolated copies (#5).
- Merge short projected edges, connect compatible ways and set shared tangents (#6, #8).
- Set terrain widths, asphalt and truck start. Launch isolated preview and check the map log (#7).
- Retain descriptor, Steam relaunch, raw export warning and layer checks (#1-3).
