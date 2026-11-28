// Small geometry helpers (no dependencies).

export interface Point {
  lat: number;
  lon: number;
}

export function inBBox(
  lat: number,
  lon: number,
  box: { minLat: number; maxLat: number; minLon: number; maxLon: number }
): boolean {
  return lat >= box.minLat && lat <= box.maxLat && lon >= box.minLon && lon <= box.maxLon;
}

export function haversineKm(a: Point, b: Point): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export type Ring = [number, number][];
export type Polygon = Ring[];

// Rough "does this GeoJSON polygon intersect the bbox" check.
// Good enough for NWS alert filtering (avoids false positives for far-away
// polygons while never rejecting something whose vertex or centroid is inside).
export function polygonTouchesBBox(
  polygon: Polygon,
  box: { minLat: number; maxLat: number; minLon: number; maxLon: number }
): boolean {
  let sumLat = 0;
  let sumLon = 0;
  let n = 0;
  for (const ring of polygon) {
    for (const [lon, lat] of ring) {
      if (typeof lat !== "number" || typeof lon !== "number") continue;
      if (inBBox(lat, lon, box)) return true;
      sumLat += lat;
      sumLon += lon;
      n++;
    }
  }
  if (n === 0) return true; // no usable geometry -> assume relevant
  return inBBox(sumLat / n, sumLon / n, box);
}

// Extract a representative point from a GeoJSON geometry (for the map).
export function geometryCenter(geometry: unknown): Point | null {
  const g = geometry as { type?: string; coordinates?: unknown };
  if (!g || typeof g !== "object") return null;
  const c = g.coordinates;
  if (!c) return null;
  switch (g.type) {
    case "Point": {
      const p = c as [number, number];
      return { lat: p[1], lon: p[0] };
    }
    case "Polygon": {
      const ring = (c as Ring[])[0];
      if (!ring || ring.length === 0) return null;
      let slat = 0, slon = 0;
      for (const [lon, lat] of ring) {
        slat += lat;
        slon += lon;
      }
      return { lat: slat / ring.length, lon: slon / ring.length };
    }
    default:
      return null;
  }
}

export function normalizeAddress(a: string): string {
  return a
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
