/**
 * heights.ts — Authoritative building height enrichment from city open data.
 *
 * Many cities publish LiDAR-derived building heights as open data. This module
 * fetches those heights by bounding box and matches them to OSM building
 * footprints by centroid proximity, replacing OSM's often-missing height tags
 * with cm-accurate LiDAR values.
 *
 * Supported cities (auto-detected by location):
 *   - NYC:    data.cityofnewyork.us (Socrata API) — Building Footprints w/ Heights
 *   - SF:     data.sfgov.org (ArcGIS REST) — 3D San Francisco Model
 *   - LA:     geohub.lacity.org (ArcGIS REST) — Building Outlines
 *   - Chicago: data.cityofchicago.org (Socrata API) — Building Footprints w/ Heights
 *
 * Falls through gracefully (returns OSM buildings unchanged) outside supported
 * cities or on any fetch error.
 */

import type { LatLng, BBox } from "./geo";
import type { BuildingFootprint } from "./osm";
import { haversine } from "./geo";

export interface HeightSource {
  city: string;
  matched: number;
  total: number;
}

export interface HeightEnrichment {
  buildings: BuildingFootprint[];
  source: HeightSource | null;
}

interface AuthoritativeBuilding {
  lat: number;
  lng: number;
  height: number; // meters
  footprintArea?: number;
}

/** Detect which city's open-data source to use based on the bbox center. */
function detectCity(bbox: BBox): string | null {
  const cLat = (bbox.south + bbox.north) / 2;
  const cLng = (bbox.west + bbox.east) / 2;
  // NYC metro
  if (cLat > 40.4 && cLat < 41.0 && cLng > -74.3 && cLng < -73.6) return "nyc";
  // SF Bay Area
  if (cLat > 37.2 && cLat < 38.0 && cLng > -122.7 && cLng < -121.8) return "sf";
  // LA County
  if (cLat > 33.7 && cLat < 34.4 && cLng > -118.7 && cLng < -117.9) return "la";
  // Chicago metro
  if (cLat > 41.5 && cLat < 42.2 && cLng > -88.0 && cLng < -87.4) return "chicago";
  return null;
}

/**
 * Fetch authoritative building heights from NYC OpenData (Socrata).
 * Dataset: Building Footprints with Heights (2020).
 */
async function fetchNycHeights(bbox: BBox): Promise<AuthoritativeBuilding[]> {
  // NYC Building Footprints dataset (5zhs-2jue): height_roof in feet, the_geom polygon.
  // Socrata uses within_box(the_geom, south, west, north, east).
  const where = `within_box(the_geom, ${bbox.south}, ${bbox.west}, ${bbox.north}, ${bbox.east})`;
  const url =
    `https://data.cityofnewyork.us/resource/5zhs-2jue.json?$select=height_roof,shape_area,the_geom` +
    `&$where=${encodeURIComponent(where)}&$limit=5000`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`NYC API ${res.status}`);
  const rows = (await res.json()) as Array<{
    height_roof?: string;
    shape_area?: string;
    the_geom?: { type: string; coordinates: number[][][][] | number[][][] };
  }>;
  const out: AuthoritativeBuilding[] = [];
  for (const r of rows) {
    const h = parseFloat(r.height_roof ?? "");
    if (!Number.isFinite(h) || h <= 0) continue;
    const geom = r.the_geom;
    if (!geom || !geom.coordinates) continue;
    // Handle both Polygon [ring] and MultiPolygon [poly][ring]
    let ring: number[][];
    if (geom.type === "Polygon") {
      ring = (geom.coordinates as number[][][])[0];
    } else if (geom.type === "MultiPolygon") {
      ring = (geom.coordinates as number[][][][])[0][0];
    } else continue;
    if (!ring || ring.length < 3) continue;
    let clat = 0, clng = 0;
    const n = ring.length - 1;
    for (let i = 0; i < n; i++) { clng += ring[i][0]; clat += ring[i][1]; }
    out.push({ lat: clat / n, lng: clng / n, height: h * 0.3048, footprintArea: parseFloat(r.shape_area ?? "") || undefined });
  }
  return out;
}

/**
 * Fetch authoritative building heights from SF OpenData (ArcGIS REST).
 * Dataset: 3D San Francisco Model — building masses with heights.
 */
async function fetchSfHeights(bbox: BBox): Promise<AuthoritativeBuilding[]> {
  const geometry = JSON.stringify({
    xmin: bbox.west,
    ymin: bbox.south,
    xmax: bbox.east,
    ymax: bbox.north,
    spatialReference: { wkid: 4326 },
  });
  const url =
    `https://services.sfmta.com/arcgis/rest/services/3D/SF_3D_Model/FeatureServer/0/query` +
    `?geometry=${encodeURIComponent(geometry)}&geometryType=esriGeometryEnvelope` +
    `&inSR=4326&outSR=4326&spatialRel=esriSpatialRelIntersects` +
    `&outFields=CENTER_LAT,CENTER_LON,BLDG_HEIGHT&returnGeometry=false&f=json&resultRecordCount=5000`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SF API ${res.status}`);
  const j = (await res.json()) as { features?: Array<{ attributes?: Record<string, number> }> };
  const out: AuthoritativeBuilding[] = [];
  for (const f of j.features ?? []) {
    const a = f.attributes ?? {};
    const h = a.BLDG_HEIGHT ?? a.BUILDING_HEIGHT;
    const lat = a.CENTER_LAT;
    const lng = a.CENTER_LON;
    if (!Number.isFinite(h) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({ lat, lng, height: h });
  }
  return out;
}

/**
 * Fetch authoritative building heights from LA GeoHub (ArcGIS REST).
 * Dataset: Building Outlines with height attributes.
 */
async function fetchLaHeights(bbox: BBox): Promise<AuthoritativeBuilding[]> {
  const geometry = JSON.stringify({
    xmin: bbox.west,
    ymin: bbox.south,
    xmax: bbox.east,
    ymax: bbox.north,
    spatialReference: { wkid: 4326 },
  });
  const url =
    `https://maps.lacity.org/lahub/rest/services/Building_Outlines/FeatureServer/0/query` +
    `?geometry=${encodeURIComponent(geometry)}&geometryType=esriGeometryEnvelope` +
    `&inSR=4326&outSR=4326&spatialRel=esriSpatialRelIntersects` +
    `&outFields=HEIGHT_,Shape&returnCentroid=true&f=json&resultRecordCount=5000`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`LA API ${res.status}`);
  const j = (await res.json()) as {
    features?: Array<{
      attributes?: Record<string, number>;
      centroid?: { x: number; y: number };
    }>;
  };
  const out: AuthoritativeBuilding[] = [];
  for (const f of j.features ?? []) {
    const h = f.attributes?.HEIGHT_ ?? f.attributes?.HEIGHT;
    const lat = f.centroid?.y;
    const lng = f.centroid?.x;
    if (!Number.isFinite(h) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({ lat, lng, height: h });
  }
  return out;
}

/**
 * Fetch authoritative building heights from Chicago OpenData (Socrata).
 * Dataset: Building Footprints (current) with heights.
 */
async function fetchChicagoHeights(bbox: BBox): Promise<AuthoritativeBuilding[]> {
  const where = `within_box(the_geom, ${bbox.south}, ${bbox.west}, ${bbox.north}, ${bbox.east})`;
  const url =
    `https://data.cityofchicago.org/resource/55zb-b6aa.json` +
    `?$select=height_m,latitude,longitude&$where=${encodeURIComponent(where)}&$limit=5000`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Chicago API ${res.status}`);
  const rows = (await res.json()) as Array<{
    height_m?: string;
    latitude?: string;
    longitude?: string;
  }>;
  const out: AuthoritativeBuilding[] = [];
  for (const r of rows) {
    const h = parseFloat(r.height_m ?? "");
    const lat = parseFloat(r.latitude ?? "");
    const lng = parseFloat(r.longitude ?? "");
    if (!Number.isFinite(h) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({ lat, lng, height: h });
  }
  return out;
}

/** Fetch authoritative heights for the bbox from the appropriate city source. */
export async function fetchAuthoritativeHeights(
  bbox: BBox,
): Promise<{ buildings: AuthoritativeBuilding[]; city: string } | null> {
  const city = detectCity(bbox);
  if (!city) return null;
  try {
    let buildings: AuthoritativeBuilding[] = [];
    switch (city) {
      case "nyc":
        buildings = await fetchNycHeights(bbox);
        break;
      case "sf":
        buildings = await fetchSfHeights(bbox);
        break;
      case "la":
        buildings = await fetchLaHeights(bbox);
        break;
      case "chicago":
        buildings = await fetchChicagoHeights(bbox);
        break;
    }
    return { buildings, city };
  } catch {
    return null;
  }
}

/**
 * Enrich OSM buildings with authoritative LiDAR heights.
 *
 * For each OSM building whose height was guessed (heightSource === "default"),
 * find the nearest authoritative building within `matchRadius` meters and
 * replace its height. Buildings with OSM height tags are left as-is (they're
 * usually accurate).
 *
 * Uses a uniform lat/lng grid for efficient nearest-neighbor lookup.
 */
export function enrichBuildingsWithHeights(
  osmBuildings: BuildingFootprint[],
  auth: AuthoritativeBuilding[],
  matchRadius = 15,
): { buildings: BuildingFootprint[]; matched: number } {
  if (auth.length === 0) return { buildings: osmBuildings, matched: 0 };

  // Build a grid index of authoritative building centroids.
  const R_EARTH = 6378137;
  const DEG = Math.PI / 180;
  const avgLat = auth.reduce((s, b) => s + b.lat, 0) / auth.length;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const cellLat = matchRadius / (R_EARTH * DEG);
  const cellLng = matchRadius / (R_EARTH * DEG * cosLat);
  const grid = new Map<string, AuthoritativeBuilding[]>();
  for (const b of auth) {
    const k = Math.floor(b.lat / cellLat) + "," + Math.floor(b.lng / cellLng);
    let arr = grid.get(k);
    if (!arr) {
      arr = [];
      grid.set(k, arr);
    }
    arr.push(b);
  }

  const findNearest = (lat: number, lng: number): AuthoritativeBuilding | null => {
    const cx = Math.floor(lat / cellLat);
    const cy = Math.floor(lng / cellLng);
    let best: AuthoritativeBuilding | null = null;
    let bestD = matchRadius; // meters
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(`${cx + dx},${cy + dy}`);
        if (!arr) continue;
        for (const b of arr) {
          const d = haversine({ lat, lng }, { lat: b.lat, lng: b.lng });
          if (d < bestD) {
            bestD = d;
            best = b;
          }
        }
      }
    }
    return best;
  };

  // Compute OSM building centroids (simple average of ring vertices).
  const centroid = (ring: LatLng[]): LatLng => {
    let lat = 0,
      lng = 0;
    const n = ring.length - (ring.length > 1 && ring[0].lat === ring[ring.length - 1].lat ? 1 : 0);
    for (let i = 0; i < n; i++) {
      lat += ring[i].lat;
      lng += ring[i].lng;
    }
    return { lat: lat / n, lng: lng / n };
  };

  let matched = 0;
  const enriched = osmBuildings.map((b) => {
    // Only replace guessed heights; keep OSM-tagged heights.
    if (b.heightSource !== "default") return b;
    const c = centroid(b.ring);
    const nearest = findNearest(c.lat, c.lng);
    if (nearest && nearest.height > 0) {
      matched++;
      return {
        ...b,
        height: nearest.height,
        heightSource: "lidar" as const,
      };
    }
    return b;
  });

  return { buildings: enriched, matched };
}

// Extend the BuildingFootprint heightSource union to include "lidar"
declare module "./osm" {
  interface BuildingFootprint {
    heightSource: "tag" | "levels" | "default" | "lidar";
  }
}
