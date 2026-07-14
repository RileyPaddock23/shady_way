/**
 * plan.ts — High-level trip planning orchestrator.
 *
 * Wires together: OSM fetch → graph build → shade annotation → shade-aware
 * route + shortest-route comparison → response payload for the UI.
 */

import type { LatLng, BBox } from "./geo";
import { bboxFromEndpoints, bboxAreaKm2, haversine, expandBBox } from "./geo";
import { fetchOsmData, type BuildingFootprint, type OsmData, type TreePoint, type TreeRow } from "./osm";
import { getSunPosition, type SunPosition } from "./solar";
import { buildShadeIndex, type ShadeIndex } from "./shade";
import { fetchAuthoritativeHeights, enrichBuildingsWithHeights } from "./heights";
import { fetchTerrainGrid, terrainStats, type TerrainGrid } from "./terrain";
import { fetchExtraFootprints } from "./extra-footprints";
import {
  buildGraph,
  splitEdgesAtCrossings,
  mergeNearbyNodes,
  annotateShade,
  nearestNode,
  nearestNodes,
  snapToEdge,
  streetNameAtNode,
  routeShadeAwareMulti,
  routeShortestMulti,
  buildDirectRoute,
  withAccessSegments,
  type RouteGraph,
  type RouteResult,
  type GraphEdge,
} from "./routing";

// ---- In-memory OSM cache (so time/alpha scrubbing doesn't refetch) ----
interface CacheEntry {
  osm: OsmData;
  fetchedAt: number;
}
const osmCache = new Map<string, CacheEntry>();
const OSM_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function bboxKey(b: BBox): string {
  // Quantize to ~1m so identical routes reuse the cache.
  const q = (x: number) => x.toFixed(5);
  return `${q(b.south)},${q(b.west)},${q(b.north)},${q(b.east)}`;
}

async function fetchOsmCached(bbox: BBox): Promise<OsmData> {
  const key = bboxKey(bbox);
  const hit = osmCache.get(key);
  if (hit && Date.now() - hit.fetchedAt < OSM_CACHE_TTL) {
    return hit.osm;
  }
  const osm = await fetchOsmData(bbox);
  osmCache.set(key, { osm, fetchedAt: Date.now() });
  // Trim cache if it grows large (each entry can be 50MB+ for dense areas)
  if (osmCache.size > 6) {
    const oldest = [...osmCache.entries()].sort(
      (a, b) => a[1].fetchedAt - b[1].fetchedAt,
    )[0];
    if (oldest) osmCache.delete(oldest[0]);
  }
  return osm;
}

// ---- Height data cache (LiDAR from city open data) ----
const heightsCache = new Map<string, { buildings: import("./heights").AuthoritativeBuilding[]; city: string; fetchedAt: number }>();
const HEIGHTS_CACHE_TTL = 30 * 60 * 1000; // 30 minutes (heights change slowly)

async function fetchHeightsCached(
  b: BBox,
): Promise<{ buildings: import("./heights").AuthoritativeBuilding[]; city: string } | null> {
  const key = bboxKey(b);
  const hit = heightsCache.get(key);
  if (hit && Date.now() - hit.fetchedAt < HEIGHTS_CACHE_TTL) {
    return { buildings: hit.buildings, city: hit.city };
  }
  const auth = await fetchAuthoritativeHeights(b);
  if (!auth) return null;
  heightsCache.set(key, { buildings: auth.buildings, city: auth.city, fetchedAt: Date.now() });
  if (heightsCache.size > 4) {
    const oldest = [...heightsCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0];
    if (oldest) heightsCache.delete(oldest[0]);
  }
  return auth;
}

// ---- Terrain DEM cache ----
const terrainCache = new Map<string, { grid: TerrainGrid; fetchedAt: number }>();
const TERRAIN_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

async function fetchTerrainCached(b: BBox): Promise<TerrainGrid | null> {
  const key = bboxKey(b);
  const hit = terrainCache.get(key);
  if (hit && Date.now() - hit.fetchedAt < TERRAIN_CACHE_TTL) {
    return hit.grid;
  }
  const grid = await fetchTerrainGrid(b);
  if (!grid) return null;
  terrainCache.set(key, { grid, fetchedAt: Date.now() });
  if (terrainCache.size > 4) {
    const oldest = [...terrainCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0];
    if (oldest) terrainCache.delete(oldest[0]);
  }
  return grid;
}

export interface PlanInput {
  origin: LatLng;
  destination: LatLng;
  date: Date;
  alpha: number; // shade preference [0, 0.85]
}

export interface BuildingForViz {
  id: number;
  ring: LatLng[];
  height: number;
  heightSource: string;
  name: string | null;
}

export interface TreeForViz {
  lat: number;
  lng: number;
  height: number;
  radius: number;
}

export interface EdgeShadeViz {
  geometry: LatLng[];
  shade: number;
  length: number;
}

export interface PlanResult {
  sun: SunPosition;
  origin: LatLng;
  destination: LatLng;
  bbox: { south: number; west: number; north: number; east: number };
  buildings: BuildingForViz[];
  shadeRoute: RouteResult | null;
  shortestRoute: RouteResult | null;
  edges: EdgeShadeViz[];
  stats: {
    buildingCount: number;
    treeCount: number;
    edgeCount: number;
    wayCount: number;
    bboxAreaKm2: number;
    straightLineM: number;
    routeMarginM: number; // extra distance the shade route covers vs shortest
    shadeGainPct: number; // shade fraction improvement (pts)
    heightSource: string | null; // "nyc" | "sf" | "la" | "chicago" | null
    terrainShadow: boolean;
  };
  warnings: string[];
}

const MAX_BBOX_KM2 = 12; // cap query area (~3.5km x 3.5km) to bound memory

export async function planTrip(input: PlanInput): Promise<PlanResult> {
  const { origin, destination, date, alpha } = input;
  const warnings: string[] = [];
  let heightSourceUsed: string | null = null;
  let terrainUsed = false;

  const straight = haversine(origin, destination);
  // margin: enough to capture detours and surrounding shade-casting buildings
  const margin = Math.max(180, straight * 0.4 + 200);
  const tightBbox = bboxFromEndpoints(origin, destination, margin);
  // A wider bbox used only when the tight one fails to connect (winding paths
  // that escape the rectangle). ~2.2x the margin.
  const wideBbox = expandBBox(
    bboxFromEndpoints(origin, destination, Math.max(400, straight * 0.9 + 400)),
    Math.max(200, straight * 0.3),
  );

  const tightArea = bboxAreaKm2(tightBbox);
  const wideArea = bboxAreaKm2(wideBbox);
  if (tightArea > MAX_BBOX_KM2) {
    warnings.push(
      `Route spans ${tightArea.toFixed(1)} km² which exceeds the ${MAX_BBOX_KM2} km² query limit. Results may be incomplete.`,
    );
  }

  // 1. Sun position (at the route midpoint, time-aware)
  const midPoint: LatLng = {
    lat: (origin.lat + destination.lat) / 2,
    lng: (origin.lng + destination.lng) / 2,
  };
  const sun = getSunPosition(midPoint, date);

  // ---- Helper: run the full pipeline for a given bbox ----
  interface Attempt {
    osm: OsmData;
    graph: RouteGraph;
    shadeIndex: ShadeIndex;
    shadeRoute: RouteResult | null;
    shortestRoute: RouteResult | null;
    originSnapped: boolean;
    destSnapped: boolean;
    originSnapDist: number | null;
    destSnapDist: number | null;
  }
  async function attempt(b: BBox): Promise<Attempt> {
    const osm = await fetchOsmCached(b);
    // Enrich building heights with authoritative LiDAR data where available
    // (NYC, SF, LA, Chicago). Cached so time-scrubbing doesn't refetch.
    let enrichedOsm = osm;
    if (osm.buildings.length > 0) {
      const auth = await fetchHeightsCached(b);
      if (auth) {
        const { buildings, matched } = enrichBuildingsWithHeights(osm.buildings, auth.buildings);
        if (matched > 0) {
          enrichedOsm = { ...osm, buildings };
          if (!heightSourceUsed) heightSourceUsed = auth.city;
        }
      }
    }
    // Footprint enrichment: fetch additional buildings where OSM is sparse
    if (enrichedOsm.buildings.length < 200) {
      const extras = await fetchExtraFootprints(enrichedOsm, b, bboxAreaKm2(b));
      if (extras.length > 0) {
        enrichedOsm = { ...enrichedOsm, buildings: [...enrichedOsm.buildings, ...extras] };
      }
    }
    let graph = buildGraph(enrichedOsm);
    // Build topology: geometrically split edges where ways from different
    // OSM ways cross (footways × roads, paths × streets) so the pedestrian
    // graph actually connects at those crossings. Then merge any remaining
    // near-coincident nodes.
    graph = splitEdgesAtCrossings(graph);
    graph = mergeNearbyNodes(graph, 4);
    const shadeIndex = buildShadeIndex(enrichedOsm.buildings, sun, midPoint, enrichedOsm.trees, enrichedOsm.treeRows);
    // Fetch terrain DEM grid (cached) for hill-shadow computation
    const terrainGrid = await fetchTerrainCached(b);
    const terrainConfig = terrainGrid
      ? {
          grid: terrainGrid,
          combine: (buildingShade: number, terrainShade: number) =>
            // Union: shaded if buildings OR terrain block the sun
            1 - (1 - buildingShade) * (1 - terrainShade),
        }
      : null;
    if (terrainGrid && !terrainUsed) {
      terrainUsed = !!terrainGrid;
    }
    annotateShade(graph, shadeIndex, 5, terrainConfig);

    // ---- Edge-snapping + multi-node BFS ----
    // 1. Edge-snap origin and destination: project onto the nearest street edge,
    //    create a virtual junction node, and split the edge. This handles points
    //    that aren't near a junction but are near a street.
    const originSnap = snapToEdge(graph, origin, shadeIndex, 250);
    const destSnap = snapToEdge(graph, destination, shadeIndex, 250);

    // 2. Gather multi-node candidates: the edge-snap node + K nearest routable
    //    nodes. Multi-source Dijkstra from all candidates finds a path even if
    //    the single nearest node is in a disconnected pocket.
    const K = 5;
    const originCandidates = new Set<number>();
    originCandidates.add(originSnap.node.id);
    for (const c of nearestNodes(graph, origin, K, 300)) {
      originCandidates.add(c.node.id);
    }
    const destCandidates = new Set<number>();
    destCandidates.add(destSnap.node.id);
    for (const c of nearestNodes(graph, destination, K, 300)) {
      destCandidates.add(c.node.id);
    }

    let shadeRoute: RouteResult | null = null;
    let shortestRoute: RouteResult | null = null;
    if (originCandidates.size > 0 && destCandidates.size > 0) {
      const baseShade = routeShadeAwareMulti(
        graph, [...originCandidates], [...destCandidates], { alpha },
      );
      const baseShort = routeShortestMulti(
        graph, [...originCandidates], [...destCandidates],
      );
      // Find street names at the snapped nodes for the access instructions
      const originStreetName = streetNameAtNode(graph, originSnap.node.id) ?? null;
      const destStreetName = streetNameAtNode(graph, destSnap.node.id) ?? null;
      if (baseShade) {
        shadeRoute = withAccessSegments(
          baseShade, origin, destination, originSnap.node, destSnap.node,
          shadeIndex, originStreetName, destStreetName,
        );
      }
      if (baseShort) {
        shortestRoute = withAccessSegments(
          baseShort, origin, destination, originSnap.node, destSnap.node,
          shadeIndex, originStreetName, destStreetName,
        );
      }
    }
    return {
      osm: enrichedOsm,
      graph,
      shadeIndex,
      shadeRoute,
      shortestRoute,
      originSnapped: !!originSnap,
      destSnapped: !!destSnap,
      originSnapDist: originSnap?.distance ?? null,
      destSnapDist: destSnap?.distance ?? null,
    };
  }

  // 2. First attempt with the tight bbox (cached, fast for scrubbing).
  let result = await attempt(tightBbox);

  // 3. If routing failed (but streets exist), retry once with the wider bbox.
  //    This catches cases where the actual walkable path winds outside the
  //    tight rectangle and got truncated. Skip if even the tight bbox is large
  //    (wide would be ~2x memory → OOM risk).
  if (
    !result.shadeRoute &&
    result.osm.ways.length > 0 &&
    wideArea <= MAX_BBOX_KM2 &&
    tightArea <= MAX_BBOX_KM2 * 0.6
  ) {
    const retry = await attempt(wideBbox);
    if (retry.shadeRoute) {
      // The wider bbox connected — use it. Free the tight-bbox attempt.
      result = retry;
      warnings.push(
        "Used an expanded search area to connect this route (the direct path wasn't in the street network).",
      );
    } else if (retry.osm.ways.length > result.osm.ways.length) {
      result = retry;
    }
  }

  if (result.osm.ways.length === 0) {
    warnings.push("No walkable streets were found in this area from OpenStreetMap.");
  }
  // Warn (not fail) when the snap distance is large — the access segment
  // bridges the gap, but the user should know the start/end is far from a street.
  if (result.originSnapDist !== null && result.originSnapDist > 200) {
    warnings.push(
      `Start point is ${Math.round(result.originSnapDist)} m from the nearest street — a direct access segment was added.`,
    );
  }
  if (result.destSnapDist !== null && result.destSnapDist > 200) {
    warnings.push(
      `End point is ${Math.round(result.destSnapDist)} m from the nearest street — a direct access segment was added.`,
    );
  }

  let shadeRoute = result.shadeRoute;
  let shortestRoute = result.shortestRoute;

  // 4. Straight-line fallback: if the graph still can't connect the endpoints,
  //    build a direct route with shade computed along it. This is common where
  //    footways and roads aren't linked in OSM (parks, campuses) or where the
  //    points sit in a pedestrian island with no mapped connections.
  if (!shadeRoute) {
    shadeRoute = buildDirectRoute(origin, destination, result.shadeIndex);
    shortestRoute = null; // no valid street-path comparison available
    warnings.push(
      "The pedestrian network couldn't fully connect these points in OpenStreetMap (a common data gap where footways and roads aren't linked). Showing a direct route with shade estimates instead.",
    );
  }

  const usedBbox = result.osm.bbox;
  const area = bboxAreaKm2(usedBbox);

  // 5. Edges for visualization (shade heatmap) — cap to bound response size
  const allEdges = dedupeEdges(result.graph.edges);
  const edges: EdgeShadeViz[] = (allEdges.length > 3000 ? allEdges.slice(0, 3000) : allEdges).map((e) => ({
    geometry: e.geometry,
    shade: e.shade,
    length: e.length,
  }));

  // 6. Stats
  const routeMarginM =
    shadeRoute && shortestRoute && !shadeRoute.isFallback
      ? shadeRoute.distance - shortestRoute.distance
      : 0;
  const shadeGainPct =
    shadeRoute && shortestRoute && !shadeRoute.isFallback
      ? (shadeRoute.shadeFraction - shortestRoute.shadeFraction) * 100
      : 0;

  // Route geometry for proximity filtering of visualization data
  const routeGeom = shadeRoute?.geometry ?? [];

  // Buildings for visualization: only those near the shade route (within 40m),
  // capped to keep the response small and the map decluttered.
  const allBuildings = result.osm.buildings;
  const buildings: BuildingForViz[] = filterBuildingsNearRoute(allBuildings, routeGeom, 40, 300).map((b) => ({
    id: b.id,
    ring: b.ring,
    height: b.height,
    heightSource: b.heightSource,
    name: b.name,
  }));

  // Trees for visualization: only those near the shade route (within 60m),
  // capped to keep the response small. Includes both point trees and tree_row
  // samples (already expanded in the shade index, but we send the raw points).
  const treesNearRoute = filterTreesNearRoute(result.osm.trees, result.osm.treeRows, routeGeom, 60, 400);
  const trees: TreeForViz[] = treesNearRoute;

  return {
    sun,
    origin,
    destination,
    bbox: usedBbox,
    buildings,
    trees,
    shadeRoute,
    shortestRoute,
    edges,
    stats: {
      buildingCount: result.osm.buildings.length,
      treeCount: result.osm.trees.length + result.osm.treeRows.length,
      edgeCount: result.graph.edges.length,
      wayCount: result.osm.ways.length,
      bboxAreaKm2: area,
      straightLineM: straight,
      routeMarginM,
      shadeGainPct,
      heightSource: heightSourceUsed,
      terrainShadow: terrainUsed,
    },
    warnings,
  };
}

/** Deduplicate undirected edges (graph stores both directions). */
function dedupeEdges(edges: GraphEdge[]): GraphEdge[] {
  const seen = new Set<string>();
  const out: GraphEdge[] = [];
  for (const e of edges) {
    const key = e.from < e.to ? `${e.from}-${e.to}` : `${e.to}-${e.from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/**
 * Filter buildings to those within `bufferM` of the route polyline.
 * Uses a coarse grid index on the route geometry for fast proximity queries.
 * Caps the result to `maxBuildings`.
 */
function filterBuildingsNearRoute(
  buildings: BuildingFootprint[],
  routeGeom: LatLng[],
  bufferM: number,
  maxBuildings: number,
): BuildingFootprint[] {
  if (routeGeom.length < 2 || buildings.length === 0) return buildings.slice(0, maxBuildings);
  const out: BuildingFootprint[] = [];
  const bufferSq = bufferM * bufferM;

  const R_EARTH = 6378137;
  const DEG = Math.PI / 180;
  const avgLat = routeGeom.reduce((s, p) => s + p.lat, 0) / routeGeom.length;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const cellLat = 60 / (R_EARTH * DEG);
  const cellLng = 60 / (R_EARTH * DEG * cosLat);
  const routeGrid = new Map<string, LatLng[]>();
  for (const p of routeGeom) {
    const k = Math.floor(p.lat / cellLat) + "," + Math.floor(p.lng / cellLng);
    let arr = routeGrid.get(k);
    if (!arr) {
      arr = [];
      routeGrid.set(k, arr);
    }
    arr.push(p);
  }

  const dist2 = (a: LatLng, b: LatLng): number => {
    const dLat = (a.lat - b.lat) * DEG * R_EARTH;
    const dLng = (a.lng - b.lng) * DEG * R_EARTH * cosLat;
    return dLat * dLat + dLng * dLng;
  };

  const isNearRoute = (p: LatLng): boolean => {
    const cx = Math.floor(p.lat / cellLat);
    const cy = Math.floor(p.lng / cellLng);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = routeGrid.get(`${cx + dx},${cy + dy}`);
        if (!arr) continue;
        for (const rp of arr) {
          if (dist2(p, rp) <= bufferSq) return true;
        }
      }
    }
    return false;
  };

  for (const b of buildings) {
    if (out.length >= maxBuildings) break;
    // Check building centroid (first vertex is close enough for a filter)
    const ring = b.ring;
    if (ring.length === 0) continue;
    // Sample a few vertices for better coverage of large buildings
    const sampleStep = Math.max(1, Math.floor(ring.length / 4));
    for (let i = 0; i < ring.length; i += sampleStep) {
      if (isNearRoute(ring[i])) {
        out.push(b);
        break;
      }
    }
  }
  return out;
}

/**
 * Filter trees to those within `bufferM` of the route polyline.
 * Includes point trees and tree_rows (sampled at 5m intervals).
 * Caps the result to `maxTrees` for response size.
 */
function filterTreesNearRoute(
  trees: TreePoint[],
  treeRows: TreeRow[],
  routeGeom: LatLng[],
  bufferM: number,
  maxTrees: number,
): TreeForViz[] {
  if (routeGeom.length < 2) return [];
  const out: TreeForViz[] = [];
  const bufferSq = bufferM * bufferM;

  // Build a coarse spatial index of route points for fast proximity queries.
  // Use ~30m grid cells.
  const R_EARTH = 6378137;
  const DEG = Math.PI / 180;
  const avgLat = routeGeom.reduce((s, p) => s + p.lat, 0) / routeGeom.length;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const cellLat = 60 / (R_EARTH * DEG);
  const cellLng = 60 / (R_EARTH * DEG * cosLat);
  const routeGrid = new Map<string, LatLng[]>();
  for (const p of routeGeom) {
    const k = Math.floor(p.lat / cellLat) + "," + Math.floor(p.lng / cellLng);
    let arr = routeGrid.get(k);
    if (!arr) {
      arr = [];
      routeGrid.set(k, arr);
    }
    arr.push(p);
  }

  // Squared distance in meters (approximate, good enough for filtering)
  const dist2 = (a: LatLng, b: LatLng): number => {
    const dLat = (a.lat - b.lat) * DEG * R_EARTH;
    const dLng = (a.lng - b.lng) * DEG * R_EARTH * cosLat;
    return dLat * dLat + dLng * dLng;
  };

  const isNearRoute = (p: LatLng): boolean => {
    const cx = Math.floor(p.lat / cellLat);
    const cy = Math.floor(p.lng / cellLng);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = routeGrid.get(`${cx + dx},${cy + dy}`);
        if (!arr) continue;
        for (const rp of arr) {
          if (dist2(p, rp) <= bufferSq) return true;
        }
      }
    }
    return false;
  };

  // Point trees
  for (const t of trees) {
    if (out.length >= maxTrees) break;
    if (isNearRoute({ lat: t.lat, lng: t.lng })) {
      out.push({ lat: t.lat, lng: t.lng, height: t.height, radius: t.radius });
    }
  }

  // Tree rows: sample at 5m intervals
  for (const row of treeRows) {
    if (out.length >= maxTrees) break;
    const pts = row.geometry;
    for (let i = 0; i < pts.length; i++) {
      if (out.length >= maxTrees) break;
      // Sample every ~5m (approximate: every other point if dense)
      if (i > 0 && i < pts.length - 1) {
        const d = haversine(pts[i - 1], pts[i]);
        if (d < 5) continue;
      }
      if (isNearRoute(pts[i])) {
        out.push({ lat: pts[i].lat, lng: pts[i].lng, height: row.height, radius: row.radius });
      }
    }
  }

  return out;
}
