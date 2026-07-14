/**
 * extra-footprints.ts — Additional building footprint sources for sparse areas.
 *
 * OSM building coverage is excellent in dense cities but can be sparse in
 * suburbs and rural areas. This module provides a pluggable enrichment layer
 * that fetches additional footprints from secondary sources where OSM is thin.
 *
 * Strategy:
 *   1. If OSM building count is low relative to the area (indicating sparse
 *      coverage), fetch additional footprints via a relaxed Overpass query
 *      (building:part, man_made, ruins, etc. that the primary query misses).
 *   2. Microsoft Global ML Building Footprints and Google Open Buildings are
 *      available as bulk downloads (per-state/country GeoJSON, 100s of MB).
 *      These require a one-time download + tile-serving setup. This module
 *      documents the integration point; when a local tile cache is available,
 *      it would be queried here.
 *
 * The enrichment is conservative: it only adds buildings that don't overlap
 * existing OSM buildings (by centroid), avoiding duplicates.
 */

import type { LatLng, BBox } from "./geo";
import { haversine } from "./geo";
import type { BuildingFootprint, OsmData } from "./osm";

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

/** Heuristic: if building density < this per km², area is "sparse". */
const SPARSE_THRESHOLD = 50; // buildings/km²

/** Check if OSM building coverage is sparse for the area. */
export function isSparseCoverage(osm: OsmData, bboxAreaKm2: number): boolean {
  if (bboxAreaKm2 <= 0) return false;
  const density = osm.buildings.length / bboxAreaKm2;
  return density < SPARSE_THRESHOLD;
}

/** Build a relaxed Overpass query for additional building-like features. */
function buildRelaxedQuery(b: BBox): string {
  const s = b.south.toFixed(6);
  const w = b.west.toFixed(6);
  const n = b.north.toFixed(6);
  const e = b.east.toFixed(6);
  const bbox = `${s},${w},${n},${e}`;
  return `[out:json][timeout:15];
(
  way["building:part"](${bbox});
  way["man_made"="tower"](${bbox});
  way["man_made"="water_tower"](${bbox});
  way["historic"="ruins"](${bbox});
  way["historic"="castle"](${bbox});
  relation["building"](${bbox});
);
out body; >; out skel qt;`;
}

interface OverpassElement {
  type: string;
  id: number;
  nodes?: number[];
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
}

interface OverpassNode {
  id: number;
  lat: number;
  lon: number;
}

async function fetchRelaxedOverpass(query: string): Promise<OverpassElement[]> {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[] };
      if (json.elements) return json.elements;
    } catch {
      continue;
    }
  }
  return [];
}

/**
 * Fetch additional building footprints when OSM coverage is sparse.
 *
 * @param osm      The primary OSM data (to check sparsity + avoid duplicates)
 * @param bbox     The bounding box
 * @param areaKm2  Bbox area in km²
 * @returns Additional buildings (may be empty)
 */
export async function fetchExtraFootprints(
  osm: OsmData,
  bbox: BBox,
  areaKm2: number,
): Promise<BuildingFootprint[]> {
  if (!isSparseCoverage(osm, areaKm2)) return [];
  if (osm.buildings.length > 200) return []; // enough already

  const query = buildRelaxedQuery(bbox);
  const elements = await fetchRelaxedOverpass(query);
  if (elements.length === 0) return [];

  const nodes = new Map<number, OverpassNode>();
  for (const el of elements) {
    if (el.type === "node" && typeof (el as OverpassNode).lat === "number") {
      nodes.set(el.id, el as unknown as OverpassNode);
    }
  }

  // Build a spatial index of existing OSM building centroids (to dedupe).
  const existingCentroids = osm.buildings.map((b) => {
    const ring = b.ring;
    let lat = 0,
      lng = 0;
    const n = ring.length - 1;
    for (let i = 0; i < n; i++) {
      lat += ring[i].lat;
      lng += ring[i].lng;
    }
    return { lat: lat / n, lng: lng / n };
  });

  const isDuplicate = (lat: number, lng: number): boolean => {
    for (const c of existingCentroids) {
      if (haversine({ lat, lng }, c) < 5) return true; // within 5m = same building
    }
    return false;
  };

  const extra: BuildingFootprint[] = [];
  for (const el of elements) {
    if (el.type !== "way") continue;
    let ring: LatLng[] = [];
    if (el.geometry && el.geometry.length > 0) {
      ring = el.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
    } else if (el.nodes && el.nodes.length > 0) {
      ring = el.nodes
        .map((id) => nodes.get(id))
        .filter((n): n is OverpassNode => !!n)
        .map((n) => ({ lat: n.lat, lng: n.lon }));
    }
    if (ring.length < 4) continue;
    if (
      ring[0].lat !== ring[ring.length - 1].lat ||
      ring[0].lng !== ring[ring.length - 1].lng
    ) {
      ring.push(ring[0]);
    }
    // Centroid
    let clat = 0,
      clng = 0;
    const n = ring.length - 1;
    for (let i = 0; i < n; i++) {
      clat += ring[i].lat;
      clng += ring[i].lng;
    }
    clat /= n;
    clng /= n;
    if (isDuplicate(clat, clng)) continue;

    // Estimate height from tags or default
    const t = el.tags ?? {};
    let height = 6;
    let heightSource: BuildingFootprint["heightSource"] = "default";
    const h = parseFloat(t.height ?? "");
    if (Number.isFinite(h) && h > 0) {
      height = h;
      heightSource = "tag";
    } else {
      const levels = parseFloat(t["building:levels"] ?? "");
      if (Number.isFinite(levels) && levels > 0) {
        height = Math.max(3, levels * 3.2);
        heightSource = "levels";
      }
    }
    extra.push({
      id: el.id,
      ring,
      height,
      levels: null,
      heightSource,
      name: t.name ?? null,
    });
  }
  return extra;
}

/**
 * NOTE on Microsoft / Google footprint integration:
 *
 * Microsoft Global ML Building Footprints (https://github.com/microsoft/GlobalMLBuildingFootprints)
 * and Google Open Buildings (https://sites.research.google/open-buildings/)
 * provide comprehensive global coverage but require bulk download:
 *   - Microsoft: per-state/country GeoJSON files (100s of MB each)
 *   - Google: tiled CSV/GeoJSON on Google Cloud Storage
 *
 * To integrate these, you would:
 *   1. Download the relevant state/country file(s) once
 *   2. Load them into a spatial index (e.g., an MBTiles or PMTiles file)
 *   3. Query that index by bbox here, returning BuildingFootprint[]
 *
 * The fetchExtraFootprints function above is the integration point — when a
 * local tile cache is available, it would be queried as a first-class source
 * (higher fidelity than the relaxed Overpass query).
 */
