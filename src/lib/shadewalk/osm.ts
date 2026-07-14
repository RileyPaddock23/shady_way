/**
 * osm.ts — Fetch & parse OpenStreetMap data for ShadeWalk.
 *
 * Uses the Overpass API to retrieve, for a bounding box:
 *   - buildings (with height estimation for 3D shadow casting)
 *   - the pedestrian / walkable street network (for routing)
 *
 * Returns normalized structures used by the shade & routing engines.
 */

import type { BBox, LatLng } from "./geo";

export interface BuildingFootprint {
  id: number;
  /** Outer ring as lat/lng (closed). */
  ring: LatLng[];
  /** Estimated height in meters. */
  height: number;
  /** Levels if known. */
  levels: number | null;
  /** Source label for the height estimate. */
  heightSource: "tag" | "levels" | "default";
  name: string | null;
}

export interface OsmNode {
  id: number;
  lat: number;
  lng: number;
}

export interface OsmWay {
  id: number;
  nodeIds: number[];
  tags: Record<string, string>;
  /** Resolved lat/lng geometry. */
  geometry: LatLng[];
  /** Walkable highway class. */
  highway: string;
  /** Display name. */
  name: string | null;
}

export interface TreePoint {
  id: number;
  lat: number;
  lng: number;
  /** Canopy height in meters (estimated if not tagged). */
  height: number;
  /** Canopy radius in meters (estimated if not tagged). */
  radius: number;
  heightSource: "tag" | "genus" | "default";
}

export interface TreeRow {
  id: number;
  /** Polyline of the tree row. */
  geometry: LatLng[];
  /** Canopy height in meters. */
  height: number;
  /** Canopy radius in meters. */
  radius: number;
  heightSource: "tag" | "default";
}

export interface OsmData {
  buildings: BuildingFootprint[];
  ways: OsmWay[];
  trees: TreePoint[];
  treeRows: TreeRow[];
  nodes: Map<number, OsmNode>;
  bbox: BBox;
  /** Number of bytes fetched from Overpass (diagnostics). */
  bytes: number;
}

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];

/** Build an Overpass QL query for the bounding box. */
function buildQuery(b: BBox): string {
  const s = b.south.toFixed(6);
  const w = b.west.toFixed(6);
  const n = b.north.toFixed(6);
  const e = b.east.toFixed(6);
  const bbox = `${s},${w},${n},${e}`;
  return `[out:json][timeout:25];
(
  way["building"](${bbox});
  way["highway"="footway"](${bbox});
  way["highway"="pedestrian"](${bbox});
  way["highway"="path"](${bbox});
  way["highway"="steps"](${bbox});
  way["highway"="living_street"](${bbox});
  way["highway"="residential"](${bbox});
  way["highway"="unclassified"](${bbox});
  way["highway"="tertiary"](${bbox});
  way["highway"="track"](${bbox});
  way["highway"="service"](${bbox});
  node["natural"="tree"](${bbox});
  way["natural"="tree_row"](${bbox});
  way["natural"="tree"](${bbox});
);
out body; >; out skel qt;`;
}

const WALKABLE_HIGHWAYS = new Set([
  "footway",
  "pedestrian",
  "path",
  "steps",
  "living_street",
  "residential",
  "unclassified",
  "tertiary",
  "track",
  "service",
]);

/** Parse a height tag like "12", "12 m", "12.5m", "38 ft". Returns meters. */
function parseHeight(raw: string): number | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  let m = s.match(/^([\d.]+)\s*m$/);
  if (m) return parseFloat(m[1]);
  m = s.match(/^([\d.]+)$/);
  if (m) return parseFloat(m[1]);
  m = s.match(/^([\d.]+)\s*ft$/);
  if (m) return parseFloat(m[1]) * 0.3048;
  m = s.match(/^([\d.]+)\s*\u0027$/);
  if (m) return parseFloat(m[1]) * 0.3048;
  return null;
}

function parseLevels(raw: string): number | null {
  if (!raw) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

/** Estimate building height from OSM tags with sensible defaults. */
function estimateHeight(tags: Record<string, string>): {
  height: number;
  levels: number | null;
  heightSource: "tag" | "levels" | "default";
} {
  const h = parseHeight(tags.height ?? tags["building:height"] ?? "");
  if (h !== null && h > 0) {
    return { height: h, levels: parseLevels(tags["building:levels"]), heightSource: "tag" };
  }
  const levels = parseLevels(tags["building:levels"] ?? tags["levels"] ?? "");
  if (levels !== null && levels > 0) {
    return { height: Math.max(3, levels * 3.2), levels, heightSource: "levels" };
  }
  // Default by building type to avoid zero-shadow buildings.
  const t = tags.building ?? "";
  let defaultH = 6;
  if (/apartments|residential|flats/.test(t)) defaultH = 12;
  else if (/commercial|retail|shop|office/.test(t)) defaultH = 8;
  else if (/industrial|warehouse/.test(t)) defaultH = 7;
  else if (/garage|carport|shed/.test(t)) defaultH = 3;
  else if (/school|hospital|public/.test(t)) defaultH = 10;
  else if (/church|cathedral/.test(t)) defaultH = 14;
  return { height: defaultH, levels: null, heightSource: "default" };
}

// ---- Tree height/radius estimation ----
// Typical street tree: ~8m height, ~3m canopy radius. Adjust by genus where known.
const GENUS_HEIGHTS: Record<string, number> = {
  quercus: 12, // oak
  acer: 7, // maple
  platanus: 14, // plane/sycamore
  tilia: 10, // linden/basswood
  ulmus: 11, // elm
  fraxinus: 10, // ash
  nyssa: 9, // tupelo
  ginkgo: 9,
  zilkova: 10,
  magnolia: 6,
  prunus: 5, // cherry
  pyrus: 5, // pear
  malus: 4, // apple
  robinia: 8, // black locust
  styphnolobium: 7, // pagoda tree
};

function estimateTreeDims(tags: Record<string, string>): {
  height: number;
  radius: number;
  heightSource: "tag" | "genus" | "default";
} {
  const h = parseHeight(tags.height ?? tags["height"] ?? "");
  const circumference = parseFloat(tags.circumference ?? tags["circumference"] ?? "");
  const diameter = parseFloat(tags.diameter ?? tags["diameter:breast_height"] ?? "");
  // radius from circumference (cm) or diameter (cm)
  let radius = 3;
  if (Number.isFinite(diameter) && diameter > 0) radius = (diameter / 100) * 12; // DBH→canopy ~12x
  else if (Number.isFinite(circumference) && circumference > 0) radius = (circumference / 100 / Math.PI) * 12;
  if (h !== null && h > 0) {
    return { height: h, radius: Math.max(radius, h * 0.35), heightSource: "tag" };
  }
  const genus = (tags.genus ?? tags["taxon:genus"] ?? "").toLowerCase();
  if (genus && GENUS_HEIGHTS[genus]) {
    return { height: GENUS_HEIGHTS[genus], radius: Math.max(radius, GENUS_HEIGHTS[genus] * 0.35), heightSource: "genus" };
  }
  return { height: 8, radius, heightSource: "default" };
}

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
}

async function fetchOverpass(query: string): Promise<OverpassElement[]> {
  let lastErr: unknown = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        lastErr = new Error(`Overpass ${endpoint} returned ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { elements?: OverpassElement[] };
      if (json.elements) return json.elements;
    } catch (err) {
      lastErr = err;
      continue;
    }
  }
  throw new Error(
    `All Overpass endpoints failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

/**
 * Fetch OSM buildings + walkable network for a bounding box.
 */
export async function fetchOsmData(bbox: BBox): Promise<OsmData> {
  const query = buildQuery(bbox);
  const elements = await fetchOverpass(query);

  const nodes = new Map<number, OsmNode>();
  const buildingWays: OverpassElement[] = [];
  const highwayWays: OverpassElement[] = [];
  const treeNodeNodes: OverpassElement[] = []; // node["natural"="tree"]
  const treeRowWays: OverpassElement[] = []; // way["natural"="tree_row"] or way["natural"="tree"]

  for (const el of elements) {
    if (el.type === "node" && el.lat !== undefined && el.lon !== undefined) {
      nodes.set(el.id, { id: el.id, lat: el.lat, lng: el.lon });
      if (el.tags?.natural === "tree") treeNodeNodes.push(el);
    } else if (el.type === "way") {
      if (el.tags?.building) buildingWays.push(el);
      else if (el.tags?.highway && WALKABLE_HIGHWAYS.has(el.tags.highway))
        highwayWays.push(el);
      else if (el.tags?.natural === "tree_row" || el.tags?.natural === "tree")
        treeRowWays.push(el);
    }
  }

  // Buildings
  const buildings: BuildingFootprint[] = [];
  for (const w of buildingWays) {
    let ring: LatLng[] = [];
    if (w.geometry && w.geometry.length > 0) {
      ring = w.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
    } else if (w.nodes && w.nodes.length > 0) {
      ring = w.nodes
        .map((id) => nodes.get(id))
        .filter((n): n is OsmNode => !!n)
        .map((n) => ({ lat: n.lat, lng: n.lng }));
    }
    if (ring.length < 4) continue; // need a closed polygon
    // ensure closed
    if (
      ring[0].lat !== ring[ring.length - 1].lat ||
      ring[0].lng !== ring[ring.length - 1].lng
    ) {
      ring.push(ring[0]);
    }
    const { height, levels, heightSource } = estimateHeight(w.tags ?? {});
    buildings.push({
      id: w.id,
      ring,
      height,
      levels,
      heightSource,
      name: w.tags?.name ?? null,
    });
  }

  // Walkable ways
  const ways: OsmWay[] = [];
  for (const w of highwayWays) {
    let geometry: LatLng[] = [];
    if (w.geometry && w.geometry.length > 0) {
      geometry = w.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
    } else if (w.nodes && w.nodes.length > 0) {
      geometry = w.nodes
        .map((id) => nodes.get(id))
        .filter((n): n is OsmNode => !!n)
        .map((n) => ({ lat: n.lat, lng: n.lng }));
    }
    if (geometry.length < 2) continue;
    ways.push({
      id: w.id,
      nodeIds: w.nodes ?? [],
      geometry,
      tags: w.tags ?? {},
      highway: w.tags?.highway ?? "footway",
      name: w.tags?.name ?? null,
    });
  }

  // Trees (point features)
  const trees: TreePoint[] = [];
  for (const el of treeNodeNodes) {
    if (el.lat === undefined || el.lon === undefined) continue;
    const { height, radius, heightSource } = estimateTreeDims(el.tags ?? {});
    trees.push({
      id: el.id,
      lat: el.lat,
      lng: el.lon,
      height,
      radius,
      heightSource,
    });
  }

  // Tree rows (way features — lines of trees)
  const treeRows: TreeRow[] = [];
  for (const w of treeRowWays) {
    let geometry: LatLng[] = [];
    if (w.geometry && w.geometry.length > 0) {
      geometry = w.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
    } else if (w.nodes && w.nodes.length > 0) {
      geometry = w.nodes
        .map((id) => nodes.get(id))
        .filter((n): n is OsmNode => !!n)
        .map((n) => ({ lat: n.lat, lng: n.lng }));
    }
    if (geometry.length < 1) continue;
    const { height, radius, heightSource } = estimateTreeDims(w.tags ?? {});
    treeRows.push({ id: w.id, geometry, height, radius, heightSource: heightSource === "genus" ? "default" : heightSource });
  }

  return { buildings, ways, trees, treeRows, nodes, bbox, bytes: 0 };
}
