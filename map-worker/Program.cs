using System.Numerics;
using System.Text.Json;
using TruckLib.ScsMap;
using TruckLib.HashFs;
using TruckLib.Models.Ppd;
using GameModel = TruckLib.Models.Model;

var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
try
{
    var request = JsonSerializer.Deserialize<Request>(Console.ReadLine()!, json)!;
    if (request.Inspect is { } inspect)
    {
        var metadata = ReadModel(inspect.AssetPath, inspect.Archive);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            variants = metadata.Variants.Select(v => v.Name.ToString()),
            looks = metadata.Looks.Select(l => l.Name.ToString()),
            size = metadata.BoundingBoxDiagonalSize
        }, json));
        return;
    }
    var map = request.Source is null ? new Map() : Map.Open(request.Source);
    if (request.PlayerStart is { } start)
    {
        map.StartPosition = start.Position.Vector;
        map.StartRotation = Quaternion.CreateFromAxisAngle(Vector3.UnitY, start.YawDegrees * MathF.PI / 180);
    }
    var added = new HashSet<ulong>();
    foreach (var edit in request.Edits ?? []) MapEdits.Apply(map, edit);
    foreach (var placement in request.Placements ?? [])
    {
        if (placement.Kind == "prefab")
        {
            using var archive = HashFsReader.Open(placement.Archive!);
            var descriptor = PrefabDescriptor.Open(placement.Descriptor!, archive);
            var geometry = GameModel.Open(placement.ModelPath!, archive);
            Validate(placement, geometry);
            var rotation = Quaternion.CreateFromAxisAngle(Vector3.UnitY, placement.YawDegrees * MathF.PI / 180);
            var prefab = Prefab.Add(map, placement.Position!.Vector, placement.Asset, descriptor, geometry, rotation);
            prefab.Variant = placement.Variant!;
            prefab.Look = placement.Look!;
            added.Add(prefab.Uid);
        }
        else if (placement.Kind == "terrain")
        {
            var terrain = Terrain.Add(map, placement.Points![0].Vector, placement.Points[1].Vector,
                placement.Asset, placement.LeftSize, placement.RightSize);
            added.Add(terrain.Uid);
        }
        else if (placement.Points is { Length: > 1 } points)
        {
            var minimum = Math.Max(1.3f, placement.MinRoadLength);
            void CheckLength(Vector3 a, Vector3 b)
            {
                if (new Vector2(a.X-b.X, a.Z-b.Z).Length() < minimum)
                    throw new InvalidDataException($"Road segment shorter than {minimum} horizontal units.");
            }
            for (int i = 1; i < points.Length; i++)
                CheckLength(points[i-1].Vector, points[i].Vector);
            if (placement.Closed) CheckLength(points[^1].Vector, points[0].Vector);
            Road road;
            if (placement.AttachTo is { } connection)
            {
                var uid = Convert.ToUInt64(connection.Uid, 16);
                if (!map.MapItems.TryGetValue(uid, out var item) || item is not Prefab prefab ||
                    connection.Node >= prefab.Nodes.Count)
                    throw new InvalidDataException("The selected existing prefab node does not exist.");
                var nodePosition = prefab.Nodes[connection.Node].Position;
                if (Vector3.Distance(points[0].Vector, nodePosition) > 0.1f)
                    throw new InvalidDataException("Use the existing prefab node position as the first road point.");
                CheckLength(nodePosition, points[1].Vector);
                road = prefab.AppendRoad(connection.Node, points[1].Vector, placement.Asset);
            }
            else
            {
                road = Road.Add(map, points[0].Vector, points[1].Vector, placement.Asset);
            }
            added.Add(road.Uid);
            road.Left.Terrain.Size = placement.LeftSize;
            road.Right.Terrain.Size = placement.RightSize;
            var chain = new List<Road>{road};
            var firstRoad = road;
            foreach (var point in points.Skip(2))
            {
                road = road.Append(point.Vector, placement.Asset);
                chain.Add(road);
                road.Left.Terrain.Size = placement.LeftSize;
                road.Right.Terrain.Size = placement.RightSize;
                added.Add(road.Uid);
            }
            if (placement.Closed)
            {
                var closing = road.Append(points[0].Vector, placement.Asset);
                firstRoad.Node.Merge(closing.ForwardNode);
                closing.Recalculate();
                firstRoad.Recalculate();
                closing.Left.Terrain.Size = placement.LeftSize;
                closing.Right.Terrain.Size = placement.RightSize;
                chain.Add(closing);
                added.Add(closing.Uid);
            }
            if (placement.AttachTo is null)
            {
                // One frame per shared node. Limit grade at crests and valleys
                // independently of horizontal curvature and sample spacing.
                for (int i = 0; i < points.Length; i++)
                {
                    var node = i == chain.Count ? road.ForwardNode : chain[i].Node;
                    var prev = i == 0 && !placement.Closed ? null : chain[(i+chain.Count-1)%chain.Count];
                    var next = i == chain.Count ? null : chain[i];
                    MapEdits.AlignRoadNode(node, prev, next);
                }
                foreach (var segment in chain)
                {
                    if (placement.Smooth) segment.Material = "0";
                    segment.Recalculate();
                }
            }
        }
        else
        {
            var geometry = FindModel(placement);
            var resolved = placement with
            {
                Variant = placement.Variant ?? geometry.Variants.FirstOrDefault()?.Name.ToString(),
                Look = placement.Look ?? geometry.Looks.FirstOrDefault()?.Name.ToString()
            };
            Validate(resolved, geometry);
            var model = Model.Add(map, placement.Position!.Vector, placement.Asset,
                resolved.Variant!, resolved.Look!);
            model.Node.Rotation = Quaternion.CreateFromAxisAngle(Vector3.UnitY,
                placement.YawDegrees * MathF.PI / 180);
            added.Add(model.Uid);
        }
    }

    var fixes = 0;
    foreach (var t in map.MapItems.Values.OfType<Terrain>())
    foreach (var side in new[] { t.Left.Terrain, t.Right.Terrain })
    for (int k=0;k<side.QuadData.BrushMaterials.Count;k++)
    {
        var material=side.QuadData.BrushMaterials[k];
        if (material.Name.ToString() == "profile0" && side.Profile.ToString() == "profile0")
        {
            material.Name = "0";
            side.QuadData.BrushMaterials[k]=material;
            fixes++;
        }
        }

    if (request.Output is not null)
    {
        Directory.CreateDirectory(request.Output);
        foreach (var sector in map.Sectors.Values)
        {
            var origin = new Vector2(sector.Coordinate.X, sector.Coordinate.Z) * 4000;
            if (sector.MinBoundary == Vector2.Zero && sector.MaxBoundary == new Vector2(4000))
            {
                sector.MinBoundary = origin;
                sector.MaxBoundary = origin + new Vector2(4000);
            }
        }
        map.Save(request.Output, request.Name!, false);
        map = Map.Open(Path.Combine(request.Output, request.Name + ".mbd"));
        if (added.Any(uid => !map.MapItems.ContainsKey(uid)))
            throw new InvalidDataException("A placed object did not survive reloading the saved map.");
    }

    var view = request.View;
    var items = new List<Item>();
    foreach (var item in map.MapItems.Values)
    {
        var points = item switch
        {
            Model model => [Point.From(model.Node.Position)],
            Road road => [Point.From(road.Node.Position), Point.From(road.ForwardNode.Position)],
            Terrain terrain => [Point.From(terrain.Node.Position), Point.From(terrain.ForwardNode.Position)],
            Prefab prefab => prefab.Nodes.Select(node => Point.From(node.Position)).ToArray(),
            _ => Array.Empty<Point>()
        };
        if (points.Length == 0) continue;
        var uid = item.Uid.ToString("x16");
        if (request.Select is not null ? !request.Select.Contains(uid) :
            points.Min(p => p.X) > view.X + view.Radius || points.Max(p => p.X) < view.X - view.Radius ||
            points.Min(p => p.Z) > view.Z + view.Radius || points.Max(p => p.Z) < view.Z - view.Radius)
            continue;
        var asset = item switch
        {
            Model model => model.Name.ToString(),
            Road road => road.RoadType.ToString(),
            Prefab prefab => prefab.Model.ToString(),
            _ => null
        };
        var (variant, look) = item switch
        {
            Model model => (model.Variant.ToString(), model.Look.ToString()),
            Prefab prefab => (prefab.Variant.ToString(), prefab.Look.ToString()),
            _ => ((string?)null, (string?)null)
        };
        object? properties = item switch
        {
            Model model => new { scale = Point.From(model.Scale), model.Shadows, rotation = new {
                model.Node.Rotation.X, model.Node.Rotation.Y, model.Node.Rotation.Z, model.Node.Rotation.W } },
            Road road => new { road.Length, leftSize = road.Left.Terrain.Size, rightSize = road.Right.Terrain.Size,
                startTangent = Point.From(Vector3.Transform(-Vector3.UnitZ, road.Node.Rotation)),
                endTangent = Point.From(Vector3.Transform(-Vector3.UnitZ, road.ForwardNode.Rotation)),
                startUid = road.Node.Uid.ToString("x16"), endUid = road.ForwardNode.Uid.ToString("x16") },
            _ => null
        };
        items.Add(new(uid, item.GetType().Name, asset, points, added.Contains(item.Uid), variant, look, properties));
    }
    Console.WriteLine(JsonSerializer.Serialize(new
    {
        roads = map.MapItems.Values.OfType<Road>().Select(r => new {
            look = r.RoadType.ToString(), material = r.Material.ToString(),
            left = r.Left.Look.ToString(), right = r.Right.Look.ToString()
        }).Distinct(),
        fixes, profiles = map.MapItems.Values.OfType<Terrain>().Select(t => new {
            uid=t.Uid.ToString("x16"), left=t.Left.Terrain.Profile.ToString(), right=t.Right.Terrain.Profile.ToString(),
            width=Math.Max(t.Left.Terrain.Size,t.Right.Terrain.Size), from=Point.From(t.Node.Position), to=Point.From(t.ForwardNode.Position)
        }), start=Point.From(map.StartPosition), count = items.Count, added = added.Select(uid => uid.ToString("x16")),
        items = items.OrderByDescending(item => item.Added).Take(2000)
    }, json));
}
catch (Exception error)
{
    Console.Error.WriteLine(error.Message);
    Environment.ExitCode = 1;
}

static GameModel ReadModel(string assetPath, string archivePath)
{
    using var archive = HashFsReader.Open(archivePath);
    return GameModel.Open(assetPath, archive);
}

static GameModel FindModel(Placement placement)
{
    if (placement.ModelPath is null)
        throw new InvalidDataException($"No PMD path resolved for model {placement.Asset}.");
    if (placement.Archive is not null) return ReadModel(placement.ModelPath, placement.Archive);
    foreach (var filename in placement.Archives ?? [])
    {
        using var archive = HashFsReader.Open(filename);
        if (archive.FileExists(placement.ModelPath)) return GameModel.Open(placement.ModelPath, archive);
    }
    throw new FileNotFoundException($"Cannot find {placement.ModelPath} for model {placement.Asset} in installed game archives.");
}

static void Validate(Placement placement, GameModel model)
{
    if (!model.Variants.Any(v => v.Name.ToString() == placement.Variant))
        throw new InvalidDataException($"Invalid variant '{placement.Variant}' for {placement.Asset}. Available: {string.Join(", ", model.Variants.Select(v => v.Name))}");
    if (!model.Looks.Any(l => l.Name.ToString() == placement.Look))
        throw new InvalidDataException($"Invalid look '{placement.Look}' for {placement.Asset}. Available: {string.Join(", ", model.Looks.Select(l => l.Name))}");
}

record Request(string? Source, string? Output, string? Name, View View, Placement[]? Placements,
    Inspection? Inspect, Edit[]? Edits, string[]? Select, PlayerStart? PlayerStart);
record PlayerStart(Point Position, float YawDegrees);
record Inspection(string AssetPath, string Archive);
record View(float X, float Z, float Radius);
record Placement(string Kind, string Asset, Point? Position, Point[]? Points, string? Variant, string? Look,
    float YawDegrees, float LeftSize, float RightSize, string? ModelPath, string? Archive, string? Descriptor,
    Connection? AttachTo, string[]? Archives, bool Closed, bool Smooth, float MinRoadLength = 1.3f);
record Connection(string Uid, ushort Node);
record Point(float X, float Y, float Z)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public Vector3 Vector => new(X, Y, Z);
    public static Point From(Vector3 v) => new(v.X, v.Y, v.Z);
}
record Item(string Uid, string Type, string? Asset, Point[] Points, bool Added, string? Variant, string? Look, object? Properties);
