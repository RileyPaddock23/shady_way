/**
 * geo.ts — Geographic helpers for ShadeWalk.
 *
 * Local equirectangular projection (lat/lng → meters) accurate enough for
 * areas up to ~10 km. All shade & routing math is done in local meter space
 * then projected back to lat/lng for display.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

export interface XY {
  x: number; // east, meters
  y: number; // north, meters
}

export interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

const R_EARTH = 6378137; // meters (WGS84 equatorial radius)
const DEG = Math.PI / 180;

/** Haversine great-circle distance in meters. */
export function haversine(a: LatLng, b: LatLng): number {
  const φ1 = a.lat * DEG;
  const φ2 = b.lat * DEG;
  const dφ = (b.lat - a.lat) * DEG;
  const dλ = (b.lng - a.lng) * DEG;
  const h =
    Math.sin(dφ / 2) ** 2 +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a→b in degrees [0,360), clockwise from north. */
export function bearing(a: LatLng, b: LatLng): number {
  const φ1 = a.lat * DEG;
  const φ2 = b.lat * DEG;
  const dλ = (b.lng - a.lng) * DEG;
  const y = Math.sin(dλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) -
    Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

/** Project a lat/lng into local meters around an origin. */
export function toMeters(origin: LatLng, p: LatLng): XY {
  const x = (p.lng - origin.lng) * DEG * Math.cos(origin.lat * DEG) * R_EARTH;
  const y = (p.lat - origin.lat) * DEG * R_EARTH;
  return { x, y };
}

/** Inverse: local meters → lat/lng. */
export function toLatLng(origin: LatLng, m: XY): LatLng {
  const lat = m.y / R_EARTH / DEG + origin.lat;
  const lng = m.x / (R_EARTH * DEG * Math.cos(origin.lat * DEG)) + origin.lng;
  return { lat, lng };
}

/** 2D distance in meters. */
export function dist2d(a: XY, b: XY): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Linear interpolation between two lat/lng points at parameter t∈[0,1]. */
export function lerpLatLng(a: LatLng, b: LatLng, t: number): LatLng {
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

/** Bounding box of a list of lat/lng points. */
export function boundsOf(points: LatLng[]): BBox | null {
  if (points.length === 0) return null;
  let south = Infinity,
    west = Infinity,
    north = -Infinity,
    east = -Infinity;
  for (const p of points) {
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
    if (p.lng < west) west = p.lng;
    if (p.lng > east) east = p.lng;
  }
  return { south, west, north, east };
}

/** Expand a bounding box by a margin (meters) on every side. */
export function expandBBox(b: BBox, marginMeters: number): BBox {
  const latDeg = marginMeters / (R_EARTH * DEG);
  const lngDeg =
    (marginMeters / (R_EARTH * DEG)) *
    Math.max(0.1, Math.cos(((b.north + b.south) / 2) * DEG));
  return {
    south: b.south - latDeg,
    north: b.north + latDeg,
    west: b.west - lngDeg,
    east: b.east + lngDeg,
  };
}

/** Bounding box from two corners (origin/destination) plus margin. */
export function bboxFromEndpoints(
  a: LatLng,
  b: LatLng,
  marginMeters: number,
): BBox {
  const base = boundsOf([a, b])!;
  return expandBBox(base, marginMeters);
}

export function bboxContains(b: BBox, p: LatLng): boolean {
  return (
    p.lat >= b.south && p.lat <= b.north && p.lng >= b.west && p.lng <= b.east
  );
}

export function bboxAreaKm2(b: BBox): number {
  const h = haversine(
    { lat: b.south, lng: b.west },
    { lat: b.north, lng: b.west },
  );
  const w = haversine(
    { lat: b.south, lng: b.west },
    { lat: b.south, lng: b.east },
  );
  return (h * w) / 1e6;
}

/**
 * Point-in-polygon test (ray casting) for a polygon in local meters.
 * Handles simple polygons (outer ring). Returns true if point is inside.
 */
export function pointInPolygon(p: XY, ring: XY[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i].x,
      yi = ring[i].y;
    const xj = ring[j].x,
      yj = ring[j].y;
    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Signed area of a ring in local meters (positive = CCW). */
export function signedArea(ring: XY[]): number {
  let s = 0;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    s += (ring[j].x + ring[i].x) * (ring[j].y - ring[i].y);
  }
  return s / 2;
}

/** Ensure a ring is counter-clockwise (mutates and returns it). */
export function ensureCCW(ring: XY[]): XY[] {
  if (signedArea(ring) < 0) ring.reverse();
  return ring;
}

/** Bounding box (in meters) of a ring, with optional padding. */
export function ringBBox(
  ring: XY[],
  pad = 0,
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

/** Cardinal direction label from a bearing in degrees. */
export function compassDir(deg: number): string {
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round((deg % 360) / 45) % 8];
}

/** Normalize an angle delta to [-180, 180]. */
export function normalizeDelta(d: number): number {
  return (((d + 180) % 360) + 360) % 360 - 180;
}
