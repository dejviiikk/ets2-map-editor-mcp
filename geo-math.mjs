const radians = Math.PI / 180;
const semiMajorAxis = 6_378_137;
const eccentricitySquared = 0.0066943799901413165;

function earthPosition(lat, lon) {
  const normal = semiMajorAxis / Math.sqrt(1 - eccentricitySquared * Math.sin(lat) ** 2);
  return [
    normal * Math.cos(lat) * Math.cos(lon),
    normal * Math.cos(lat) * Math.sin(lon),
    normal * (1 - eccentricitySquared) * Math.sin(lat)
  ];
}

export function localMeters(point, origin) {
  const lat = origin.lat * radians, lon = origin.lon * radians;
  const base = earthPosition(lat, lon);
  const [dx, dy, dz] = earthPosition(point.lat * radians, point.lon * radians)
    .map((coordinate, i) => coordinate - base[i]);
  if (Math.hypot(dx, dy, dz) > 250_000) {
    throw new Error('Coordinates are more than 250 km from the calibration origin. Use a closer local calibration.');
  }
  return {
    x: -Math.sin(lon) * dx + Math.cos(lon) * dy,
    z: Math.sin(lat) * (Math.cos(lon) * dx + Math.sin(lon) * dy) - Math.cos(lat) * dz
  };
}

export function calibrate({ anchors, scale, rotationDegrees, verticalScale = 1, elevationOffset = 0 }) {
  const origin = { lat: anchors[0].lat, lon: anchors[0].lon };
  const local = anchors.map(anchor => localMeters(anchor, origin));
  const means = points => points.reduce((mean, p) => ({
    x: mean.x + p.x / points.length, z: mean.z + p.z / points.length
  }), { x: 0, z: 0 });
  const input = means(local);
  const target = means(anchors);
  let a, b;
  if (anchors.length === 1 || rotationDegrees !== undefined) {
    if (scale === undefined) throw new Error('An explicit rotation or a single anchor requires a local scale.');
    const angle = (rotationDegrees ?? 0) * radians;
    a = scale * Math.cos(angle);
    b = scale * Math.sin(angle);
  } else {
    let dot = 0, cross = 0, spread = 0;
    anchors.forEach((anchor, i) => {
      const x = local[i].x - input.x;
      const z = local[i].z - input.z;
      dot += x * (anchor.x - target.x) + z * (anchor.z - target.z);
      cross += x * (anchor.z - target.z) - z * (anchor.x - target.x);
      spread += x * x + z * z;
    });
    const correlation = Math.hypot(dot, cross);
    if (spread < 1 || correlation < 1e-8) throw new Error('Calibration needs distinct geographic and map anchors.');
    const factor = scale === undefined ? 1 / spread : scale / correlation;
    a = dot * factor;
    b = cross * factor;
  }
  const projection = {
    origin, a, b,
    x: target.x - a * input.x + b * input.z,
    z: target.z - b * input.x - a * input.z,
    verticalScale, elevationOffset
  };
  const residuals = anchors.map(anchor => {
    const result = project(anchor, projection);
    return Math.hypot(result.x - anchor.x, result.z - anchor.z);
  });
  return {
    projection, gameUnitsPerMeter: Math.hypot(a, b), rotationDegrees: Math.atan2(b, a) / radians,
    rmsError: Math.sqrt(residuals.reduce((sum, error) => sum + error * error, 0) / anchors.length),
    maxError: Math.max(...residuals), residuals
  };
}

export function project(point, transform) {
  const local = localMeters(point, transform.origin);
  return {
    x: transform.x + transform.a * local.x - transform.b * local.z,
    y: transform.elevationOffset + transform.verticalScale * (point.elevation ?? 0),
    z: transform.z + transform.b * local.x + transform.a * local.z
  };
}

export function simplify(points, horizontalTolerance, verticalTolerance, fixed = new Set()) {
  const protectedIndices = [...new Set([0, ...fixed, points.length - 1])].sort((a, b) => a - b);
  const keep = new Set(protectedIndices);
  const pending = protectedIndices.slice(1).map((end, i) => [protectedIndices[i], end]);
  while (pending.length) {
    const [start, end] = pending.pop();
    const a = points[start], b = points[end];
    const dx = b.x - a.x, dz = b.z - a.z;
    const lengthSq = dx * dx + dz * dz;
    let worst = 1, split;
    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      const t = lengthSq ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lengthSq)) : 0;
      const horizontal = Math.hypot(p.x - a.x - t * dx, p.z - a.z - t * dz);
      const vertical = Math.abs(p.y - (a.y + t * (b.y - a.y)));
      const score = Math.max(horizontal / horizontalTolerance, vertical / verticalTolerance);
      if (score > worst) {
        worst = score;
        split = i;
      }
    }
    if (split !== undefined) {
      keep.add(split);
      pending.push([start, split], [split, end]);
    }
  }
  return points.filter((_, i) => keep.has(i));
}

export function grades(points, limit) {
  const steep = [];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1], to = points[i];
    const distance = Math.hypot(to.x - from.x, to.z - from.z);
    const percent = distance === 0 ? (to.y === from.y ? 0 : null) : 100 * (to.y - from.y) / distance;
    if (percent === null || Math.abs(percent) > limit) steep.push({ from, to, percent });
  }
  return steep;
}
