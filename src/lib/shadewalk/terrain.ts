/**
 * terrain.ts — Terrain elevation & hill-shadow modeling.
 *
 * Fetches a coarse elevation grid for the route bbox from Open-Meteo's free
 * elevation API (no auth, batch-capable), then computes terrain shadow by
 * ray-casting: for a given sample point, walk along the sun's azimuth toward
 * higher ground and check if any terrain rises above the sun's altitude angle.
 *
 * This catches shade from hills and ridges — significant in hilly cities like
 * SF, LA, and Seattle, especially in morning/evening when the sun is low.
 */

import type { LatLng, BBox, XY } from "./geo";
import { toMeters, haversine } from "./geo";
import type { SunPosition } from "./solar";

const DEG = Math.PI / 180;

export interface TerrainGrid {
  /** Grid origin (southwest corner) in lat/lng. */
  south: number;
  west: number;
  /** Cell size in degrees. */
  dLat: number;
  dLng: number;
  /** Number of rows (lat) and cols (lng). */
  rows: number;
  cols: number;
  /** Elevations in meters, row-major (row 0 = northmost). */
  elevations: Float32Array;
  /** Average elevation of the grid (meters). */
  avgElevation: number;
}

export interface TerrainShadowResult {
  /** True if terrain shadow was computed (grid available). */
  computed: boolean;
  /** Grid cell count. */
  cellCount: number;
  /** Average elevation (meters). */
  avgElevation: number;
  /** Max elevation range (meters) — 0 means flat terrain. */
  elevationRange: number;
}

/**
 * Fetch a coarse elevation grid for the bbox from Open-Meteo.
 * Uses a ~90m resolution (enough for hill-shadow at city scale).
 */
export async function fetchTerrainGrid(bbox: BBox): Promise<TerrainGrid | null> {
  const latSpan = bbox.north - bbox.south;
  const lngSpan = bbox.east - bbox.west;
  if (latSpan <= 0 || lngSpan <= 0) return null;

  // Target ~90m resolution. 1 deg lat ≈ 111km, so 90m ≈ 0.0008 deg.
  const targetRes = 0.0009;
  const cols = Math.min(40, Math.max(5, Math.ceil(lngSpan / targetRes)));
  const rows = Math.min(40, Math.max(5, Math.ceil(latSpan / targetRes)));

  // Build the list of sample points (row-major, north to south).
  const points: { lat: number; lng: number }[] = [];
  const dLat = latSpan / rows;
  const dLng = lngSpan / cols;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const lat = bbox.north - r * dLat;
      const lng = bbox.west + c * dLng;
      points.push({ lat, lng });
    }
  }

  // Open-Meteo elevation API accepts up to 100 points per call via the
  // `latitude` and `longitude` comma-separated params.
  const BATCH = 100;
  const elevations = new Float32Array(points.length);
  for (let i = 0; i < points.length; i += BATCH) {
    const batch = points.slice(i, i + BATCH);
    const lats = batch.map((p) => p.lat.toFixed(5)).join(",");
    const lngs = batch.map((p) => p.lng.toFixed(5)).join(",");
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const j = (await res.json()) as { elevation?: number[] };
      if (!j.elevation) return null;
      for (let k = 0; k < j.elevation.length; k++) {
        elevations[i + k] = j.elevation[k] ?? 0;
      }
    } catch {
      return null;
    }
  }

  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < elevations.length; i++) {
    sum += elevations[i];
    if (elevations[i] < min) min = elevations[i];
    if (elevations[i] > max) max = elevations[i];
  }
  const avgElevation = sum / elevations.length;

  return {
    south: bbox.south,
    west: bbox.west,
    dLat,
    dLng,
    rows: rows + 1,
    cols: cols + 1,
    elevations,
    avgElevation,
  };
}

/** Bilinear interpolation of elevation at a lat/lng point. */
export function elevationAt(grid: TerrainGrid, lat: number, lng: number): number {
  const r = (grid.south + (grid.rows - 1) * grid.dLat - lat) / grid.dLat;
  const c = (lng - grid.west) / grid.dLng;
  const r0 = Math.floor(r);
  const c0 = Math.floor(c);
  const dr = r - r0;
  const dc = c - c0;
  const r1 = Math.min(r0 + 1, grid.rows - 1);
  const c1 = Math.min(c0 + 1, grid.cols - 1);
  const rr0 = Math.max(0, Math.min(grid.rows - 1, r0));
  const cc0 = Math.max(0, Math.min(grid.cols - 1, c0));
  const e00 = grid.elevations[rr0 * grid.cols + cc0];
  const e01 = grid.elevations[rr0 * grid.cols + c1];
  const e10 = grid.elevations[r1 * grid.cols + cc0];
  const e11 = grid.elevations[r1 * grid.cols + c1];
  const e0 = e00 + (e01 - e00) * dc;
  const e1 = e10 + (e11 - e10) * dc;
  return e0 + (e1 - e0) * dr;
}

/**
 * Test whether terrain blocks the sun at a given point.
 *
 * Casts a ray from the point toward the sun (along the sun's azimuth), sampling
 * terrain elevation along the way. If any sampled terrain rises above the
 * sun's altitude angle (as seen from the point), the point is in terrain shadow.
 *
 * @param point    The test point (lat/lng)
 * @param elevation Elevation of the test point (meters)
 * @param grid     Terrain grid
 * @param sun      Sun position
 * @param maxDist  Max ray distance (meters) — shadows beyond this are ignored
 * @param stepDist Sampling interval along the ray (meters)
 */
export function isTerrainShadowed(
  point: LatLng,
  elevation: number,
  grid: TerrainGrid,
  sun: SunPosition,
  maxDist = 600,
  stepDist = 30,
): boolean {
  if (!sun.isDaytime || sun.altitude < MIN_TERRAIN_SUN_ALT) return false;
  const tanAlt = Math.tan(sun.altitude * DEG);
  if (tanAlt <= 0.001) return true; // sun at/below horizon

  // Direction TO the sun in meters (we walk uphill toward the sun).
  const sunBearingRad = sun.azimuth * DEG;
  const dx = Math.sin(sunBearingRad);
  const dy = Math.cos(sunBearingRad);

  for (let d = stepDist; d <= maxDist; d += stepDist) {
    // Sample point along the ray (in local meters from `point`)
    const sampleMeters: XY = { x: dx * d, y: dy * d };
    // Convert back to lat/lng (approximate)
    const R = 6378137;
    const cosLat = Math.max(0.1, Math.cos(point.lat * DEG));
    const sampleLat = point.lat + (sampleMeters.y / R) / DEG;
    const sampleLng = point.lng + (sampleMeters.x / (R * cosLat)) / DEG;
    const sampleElev = elevationAt(grid, sampleLat, sampleLng);
    // Required height for terrain to block the sun at distance d
    const requiredHeight = elevation + d * tanAlt;
    if (sampleElev > requiredHeight) return true;
  }
  return false;
}

const MIN_TERRAIN_SUN_ALT = 3; // degrees — terrain shadow only matters when sun is low-ish

/**
 * Compute terrain shadow statistics for diagnostics.
 */
export function terrainStats(grid: TerrainGrid): TerrainShadowResult {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < grid.elevations.length; i++) {
    const e = grid.elevations[i];
    sum += e;
    if (e < min) min = e;
    if (e > max) max = e;
  }
  return {
    computed: true,
    cellCount: grid.elevations.length,
    avgElevation: sum / grid.elevations.length,
    elevationRange: max - min,
  };
}

/**
 * Compute terrain shadow fraction for a polyline.
 *
 * For each sample point: get its elevation, then test if terrain blocks the sun.
 * Returns fraction in [0,1] where 1 = fully terrain-shadowed.
 *
 * This is layered ON TOP of building/tree shade — a point is shaded if either
 * buildings OR terrain block the sun.
 */
export function terrainShadeFractionForPolyline(
  polyline: LatLng[],
  grid: TerrainGrid,
  origin: LatLng,
  sun: SunPosition,
  samplesPerSeg = 5,
): number {
  if (polyline.length < 2) return 0;
  if (!sun.isDaytime || sun.altitude < MIN_TERRAIN_SUN_ALT) return 0; // handled by building shade

  // Skip terrain shadow if the terrain is essentially flat (range < 5m)
  const stats = terrainStats(grid);
  if (stats.elevationRange < 5) return 0;

  let shaded = 0;
  let total = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const steps = Math.max(1, samplesPerSeg);
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      const lat = a.lat + (b.lat - a.lat) * t;
      const lng = a.lng + (b.lng - a.lng) * t;
      const elev = elevationAt(grid, lat, lng);
      if (isTerrainShadowed({ lat, lng }, elev, grid, sun)) shaded++;
      total++;
    }
  }
  return total === 0 ? 0 : shaded / total;
}

// haversine re-export to satisfy unused import in some paths
void haversine;
void toMeters;
