using System.Numerics;
using System.Text.Json;
using TruckLib.ScsMap;

var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
try
{
    var request = JsonSerializer.Deserialize<Request>(Console.ReadLine()!, json)!;
    var map = request.Source is null ? new Map() : Map.Open(request.Source);
    var added = new HashSet<ulong>();
    foreach (var placement in request.Placements ?? [])
    {
        if (placement.Kind == "terrain")
        {
            var terrain = Terrain.Add(map, placement.Points![0].Vector, placement.Points[1].Vector,
                placement.Asset, placement.LeftSize, placement.RightSize);
            added.Add(terrain.Uid);
        }
        else if (placement.Points is { Length: > 1 } points)
        {
            var road = Road.Add(map, points[0].Vector, points[1].Vector, placement.Asset);
            added.Add(road.Uid);
            foreach (var point in points.Skip(2))
            {
                road = road.Append(point.Vector, placement.Asset);
                added.Add(road.Uid);
            }
        }
        else
        {
            var model = Model.Add(map, placement.Position!.Vector, placement.Asset,
                placement.Variant!, placement.Look!);
            model.Node.Rotation = Quaternion.CreateFromAxisAngle(Vector3.UnitY,
                placement.YawDegrees * MathF.PI / 180);
            added.Add(model.Uid);
        }
    }

    if (request.Output is not null)
    {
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
        if (points.Min(p => p.X) > view.X + view.Radius || points.Max(p => p.X) < view.X - view.Radius ||
            points.Min(p => p.Z) > view.Z + view.Radius || points.Max(p => p.Z) < view.Z - view.Radius)
            continue;
        var asset = item is Model m ? m.Name.ToString() : null;
        items.Add(new(item.Uid.ToString("x16"), item.GetType().Name, asset, points, added.Contains(item.Uid)));
    }
    Console.WriteLine(JsonSerializer.Serialize(new
    {
        count = items.Count, added = added.Select(uid => uid.ToString("x16")),
        items = items.OrderByDescending(item => item.Added).Take(2000)
    }, json));
}
catch (Exception error)
{
    Console.Error.WriteLine(error.Message);
    Environment.ExitCode = 1;
}

record Request(string? Source, string? Output, string? Name, View View, Placement[]? Placements);
record View(float X, float Z, float Radius);
record Placement(string Kind, string Asset, Point? Position, Point[]? Points, string? Variant, string? Look,
    float YawDegrees, float LeftSize, float RightSize);
record Point(float X, float Y, float Z)
{
    public Vector3 Vector => new(X, Y, Z);
    public static Point From(Vector3 v) => new(v.X, v.Y, v.Z);
}
record Item(string Uid, string Type, string? Asset, Point[] Points, bool Added);
