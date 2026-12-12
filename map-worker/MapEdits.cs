using System.Numerics;
using TruckLib.ScsMap;
using TruckLib.HashFs;
using GameModel = TruckLib.Models.Model;

static class MapEdits
{
    public static void Apply(Map map, Edit edit)
    {
        switch (edit.Kind)
        {
            case "moveModel":
                Require<Model>(map, edit.Uid).Move(edit.Position!.Vector);
                break;
            case "rotateModel":
                Require<Model>(map, edit.Uid).Node.Rotation = Quaternion.CreateFromAxisAngle(
                    Vector3.UnitY, edit.YawDegrees!.Value * MathF.PI / 180);
                break;
            case "delete":
                var item = Require<MapItem>(map, edit.Uid);
                if (item is not (Model or Road or Terrain or Prefab))
                    throw new InvalidDataException("This item type is not supported for deletion.");
                map.Delete(item);
                break;
            case "updateModel":
                UpdateModel(Require<Model>(map, edit.Uid), edit);
                break;
            case "updateRoad":
                var road = Require<Road>(map, edit.Uid);
                if (edit.Asset is not null) road.RoadType = edit.Asset;
                if (edit.LeftSize is float left) road.Left.Terrain.Size = left;
                if (edit.RightSize is float right) road.Right.Terrain.Size = right;
                road.Recalculate();
                break;
            case "moveRoadNode":
                var node = RoadNode(map, edit.Endpoint!);
                if (node.ForwardItem is Prefab || node.BackwardItem is Prefab)
                    throw new InvalidDataException("Move a free or road-to-road node, not a prefab control node.");
                var forward = node.ForwardItem as Road;
                var backward = node.BackwardItem as Road;
                var point = edit.Position!.Vector;
                if ((forward is not null && Vector3.Distance(forward.ForwardNode.Position, point) < 1) ||
                    (backward is not null && Vector3.Distance(backward.Node.Position, point) < 1))
                    throw new InvalidDataException("Moving this node would collapse an adjacent road segment.");
                node.Move(point);
                forward?.Recalculate();
                backward?.Recalculate();
                break;
            case "connectRoads":
                var end = RoadNode(map, new(edit.Uid!, "end"));
                var start = RoadNode(map, new(edit.OtherUid!, "start"));
                if (edit.Uid == edit.OtherUid || end.Uid == start.Uid || end.ForwardItem is not null ||
                    start.BackwardItem is not null)
                    throw new InvalidDataException("Select the free end and free start of two different road segments.");
                if (Vector3.Distance(end.Position, start.Position) <= 0.1f)
                    end.Merge(start);
                else
                {
                    if (edit.Asset is null)
                        throw new InvalidDataException("Supply a road type to bridge endpoints at different positions.");
                    var connector = Road.Add(map, end.Position, start.Position, edit.Asset);
                    end.Merge(connector.Node);
                    start.Merge(connector.ForwardNode);
                    connector.Recalculate();
                }
                Require<Road>(map, edit.Uid).Recalculate();
                Require<Road>(map, edit.OtherUid).Recalculate();
                break;
            case "attachRoad":
                var prefab = Require<Prefab>(map, edit.Uid);
                var endpoint = RoadNode(map, edit.Endpoint!);
                var index = edit.Node!.Value;
                if (index >= prefab.Nodes.Count || Vector3.Distance(prefab.Nodes[index].Position, endpoint.Position) > 0.1f)
                    throw new InvalidDataException("Select a prefab node at the same position as the free road endpoint.");
                prefab.Attach(index, endpoint);
                Require<Road>(map, edit.Endpoint!.Uid).Recalculate();
                break;
            default:
                throw new InvalidDataException($"Unsupported map edit: {edit.Kind}");
        }
    }

    static void UpdateModel(Model model, Edit edit)
    {
        var variant = edit.Variant ?? model.Variant.ToString();
        var look = edit.Look ?? model.Look.ToString();
        if (edit.Variant is not null || edit.Look is not null || edit.Asset is not null)
        {
            using var archive = HashFsReader.Open(edit.Archive!);
            var geometry = GameModel.Open(edit.ModelPath!, archive);
            if (!geometry.Variants.Any(value => value.Name.ToString() == variant) ||
                !geometry.Looks.Any(value => value.Name.ToString() == look))
                throw new InvalidDataException("The selected model variant or look does not exist in this PMD.");
            if (edit.Asset is not null) model.Name = edit.Asset;
            model.Variant = variant;
            model.Look = look;
        }
        if (edit.Scale is not null) model.Scale = edit.Scale.Vector;
        if (edit.Shadows is bool shadows) model.Shadows = shadows;
    }

    static INode RoadNode(Map map, RoadEndpoint endpoint)
    {
        var road = Require<Road>(map, endpoint.Uid);
        return endpoint.End == "start" ? road.Node : road.ForwardNode;
    }

    static T Require<T>(Map map, string? text) where T : MapItem
    {
        var uid = Convert.ToUInt64(text, 16);
        return map.MapItems.TryGetValue(uid, out var item) && item is T typed
            ? typed : throw new InvalidDataException($"UID {text} is absent or not a {typeof(T).Name}.");
    }
}

record RoadEndpoint(string Uid, string End);
record Edit(string Kind, string? Uid, string? OtherUid, RoadEndpoint? Endpoint, ushort? Node,
    Point? Position, float? YawDegrees, string? Asset, string? Variant, string? Look,
    Point? Scale, bool? Shadows, string? Archive, string? ModelPath, float? LeftSize, float? RightSize);
