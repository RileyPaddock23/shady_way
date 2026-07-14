/**
 * routing.ts — Walkable graph construction + shade-aware routing.
 *
 * Pipeline:
 *   1. Build an undirected pedestrian graph from OSM ways, splitting ways at
 *      junction nodes (nodes shared by >1 way, or way endpoints).
 *   2. For every edge, sample its shade fraction using the shade engine.
 *   3. Run Dijkstra with a shade-weighted cost:
 *        cost(e) = length * (1 - alpha * shade)
 *      alpha ∈ [0, 0.85] is the "shade preference". alpha = 0 ⇒ shortest
 *      path; larger alpha ⇒ strongly favors shaded edges, tolerating detours.
 *   4. Generate turn-by-turn directions and route statistics.
 */

import type { LatLng } from "./geo";
import { haversine, bearing, normalizeDelta, compassDir, lerpLatLng } from "./geo";
import type { OsmData, OsmWay } from "./osm";
import type { PreparedBuilding, ShadeIndex } from "./shade";
import { shadeFractionForPolyline } from "./shade";
import { terrainShadeFractionForPolyline } from "./terrain";
import type { SunPosition } from "./solar";

const WALK_SPEED = 1.4; // m/s ≈ 5.0 km/h

export interface GraphEdge {
  from: number;
  to: number;
  wayId: number;
  wayName: string | null;
  highway: string;
  geometry: LatLng[];
  length: number;
  shade: number; // [0,1]
}

export interface GraphNode {
  id: number;
  lat: number;
  lng: number;
}

export interface RouteGraph {
  nodes: Map<number, GraphNode>;
  adjacency: Map<number, GraphEdge[]>;
  edges: GraphEdge[];
}

export interface RouteStep {
  instruction: string;
  type:
    | "depart"
    | "arrive"
    | "straight"
    | "slight_left"
    | "slight_right"
    | "left"
    | "right"
    | "sharp_left"
    | "sharp_right"
    | "uturn";
  street: string | null;
  highway: string;
  distance: number; // meters
  shade: number; // weighted [0,1]
  geometry: LatLng[];
  start: LatLng;
  end: LatLng;
}

export interface RouteResult {
  steps: RouteStep[];
  geometry: LatLng[];
  distance: number; // meters
  shadedDistance: number; // meters
  shadeFraction: number; // [0,1]
  durationMin: number;
  nodeCount: number;
  /** True when this is a straight-line fallback (no connected street graph). */
  isFallback?: boolean;
}

/**
 * Build the pedestrian routing graph, splitting ways at junctions.
 */
export function buildGraph(osm: OsmData): RouteGraph {
  const nodeRef = new Map<number, number>(); // nodeId → reference count
  const nodeLoc = new Map<number, GraphNode>();

  for (const w of osm.ways) {
    for (const nid of w.nodeIds) {
      nodeRef.set(nid, (nodeRef.get(nid) ?? 0) + 1);
    }
  }
  // Resolve node locations
  for (const [id, n] of osm.nodes) {
    nodeLoc.set(id, { id, lat: n.lat, lng: n.lng });
  }

  const adjacency = new Map<number, GraphEdge[]>();
  const edges: GraphEdge[] = [];
  const oneway = new Set<string>();

  const addEdge = (e: GraphEdge) => {
    if (!adjacency.has(e.from)) adjacency.set(e.from, []);
    if (!adjacency.has(e.to)) adjacency.set(e.to, []);
    adjacency.get(e.from)!.push(e);
    adjacency.get(e.to)!.push({ ...e, from: e.to, to: e.from });
    edges.push(e);
  };

  for (const w of osm.ways) {
    if (w.nodeIds.length < 2) continue;
    // Find junction indices: endpoints + nodes referenced by >1 way
    const isJunction = (idx: number, nid: number) =>
      idx === 0 ||
      idx === w.nodeIds.length - 1 ||
      (nodeRef.get(nid) ?? 0) > 1;

    let startIdx = 0;
    for (let i = 1; i < w.nodeIds.length; i++) {
      const nid = w.nodeIds[i];
      if (isJunction(i, nid) || i === w.nodeIds.length - 1) {
        const fromId = w.nodeIds[startIdx];
        const toId = nid;
        const fromN = nodeLoc.get(fromId);
        const toN = nodeLoc.get(toId);
        if (fromN && toN) {
          const geom: LatLng[] = [];
          for (let k = startIdx; k <= i; k++) {
            const loc = nodeLoc.get(w.nodeIds[k]);
            if (loc) geom.push({ lat: loc.lat, lng: loc.lng });
          }
          let length = 0;
          for (let k = 0; k < geom.length - 1; k++) {
            length += haversine(geom[k], geom[k + 1]);
          }
          addEdge({
            from: fromId,
            to: toId,
            wayId: w.id,
            wayName: w.name,
            highway: w.highway,
            geometry: geom,
            length,
            shade: 0,
          });
        }
        startIdx = i;
      }
    }
    if (w.tags?.oneway && /yes|true|-1/.test(w.tags.oneway)) {
      oneway.add(String(w.id));
    }
  }

  // Prune isolated nodes: only keep nodes that appear as an edge endpoint
  // (i.e., junction nodes). Interior way shape-points were added to nodeLoc
  // for geometry lookups but must not be routable, otherwise nearestNode can
  // snap to a degree-0 node and routing fails.
  const routableNodes = new Map<number, GraphNode>();
  for (const id of adjacency.keys()) {
    const loc = nodeLoc.get(id);
    if (loc) routableNodes.set(id, loc);
  }

  return { nodes: routableNodes, adjacency, edges };
}

/**
 * Geometrically detect where edge polylines from DIFFERENT ways cross, insert a
 * shared junction node at each crossing, and split both edges there.
 *
 * This is the critical topology-building step for OSM pedestrian networks: a
 * footway and a road that physically cross are usually stored as two separate
 * ways with no shared node at the crossing. buildGraph (which only junctions at
 * shared node IDs / endpoints) leaves them disconnected. This function finds
 * the geometric crossings and links the graph — the standard "build topology"
 * operation in GIS.
 *
 * Uses a uniform lat/lng grid to limit candidate edge pairs.
 *
 * SKIPPED for very large graphs (> MAX_CROSSING_EDGES) to bound memory — the
 * mergeNearbyNodes + direct-route fallback handle the rest. This prevents OOM
 * kills on dense/large urban areas (e.g. 10k+ edges over a 20 km² bbox).
 */
const MAX_CROSSING_EDGES = 15000;
export function splitEdgesAtCrossings(graph: RouteGraph): RouteGraph {
  if (graph.edges.length === 0) return graph;
  if (graph.edges.length > MAX_CROSSING_EDGES) return graph;
  const R_EARTH = 6378137;
  const DEG = Math.PI / 180;

  // Grid cell size ~50 m
  const nodes = [...graph.nodes.values()];
  const avgLat =
    nodes.length > 0
      ? nodes.reduce((s, n) => s + n.lat, 0) / nodes.length
      : 0;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const cellLat = 50 / (R_EARTH * DEG);
  const cellLng = 50 / (R_EARTH * DEG * cosLat);

  // Bucket each edge's segments into grid cells.
  // segBuckets: cellKey -> list of { edgeIdx, segIdx, a: LatLng, b: LatLng }
  const segBuckets = new Map<
    string,
    { edgeIdx: number; segIdx: number; a: LatLng; b: LatLng }[]
  >();
  for (let ei = 0; ei < graph.edges.length; ei++) {
    const g = graph.edges[ei].geometry;
    for (let si = 0; si < g.length - 1; si++) {
      const a = g[si];
      const b = g[si + 1];
      // Insert segment into all cells its bbox covers.
      const minLat = Math.min(a.lat, b.lat);
      const maxLat = Math.max(a.lat, b.lat);
      const minLng = Math.min(a.lng, b.lng);
      const maxLng = Math.max(a.lng, b.lng);
      const x0 = Math.floor(minLat / cellLat);
      const x1 = Math.floor(maxLat / cellLat);
      const y0 = Math.floor(minLng / cellLng);
      const y1 = Math.floor(maxLng / cellLng);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const k = cx + "," + cy;
          let arr = segBuckets.get(k);
          if (!arr) {
            arr = [];
            segBuckets.set(k, arr);
          }
          arr.push({ edgeIdx: ei, segIdx: si, a, b });
        }
      }
    }
  }

  // Segment-segment intersection in lat/lng planar space (fine for <10 km).
  function segIntersect(
    p1: LatLng,
    p2: LatLng,
    p3: LatLng,
    p4: LatLng,
  ): { lat: number; lng: number; t: number } | null {
    const x1 = p1.lng,
      y1 = p1.lat,
      x2 = p2.lng,
      y2 = p2.lat;
    const x3 = p3.lng,
      y3 = p3.lat,
      x4 = p4.lng,
      y4 = p4.lat;
    const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(denom) < 1e-14) return null; // parallel/collinear
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom;
    const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / denom;
    if (t < 1e-9 || t > 1 - 1e-9 || u < 1e-9 || u > 1 - 1e-9) return null;
    return { lat: y1 + t * (y2 - y1), lng: x1 + t * (x2 - x1), t };
  }

  // For each edge, collect crossing points (as parameter t along the full
  // polyline) and the synthetic node ID to assign there.
  // crossings: edgeIdx -> Map<segIdx, Array<{tLocal, nodeId, point}>>
  const crossings = new Map<
    number,
    Map<number, { tLocal: number; nodeId: number; point: LatLng }[]>
  >();
  // Synthetic node IDs for crossings (negative to avoid OSM ID collision).
  let nextCrossingId = -1;
  const crossingNodeId = new Map<string, number>(); // "lat7,lng7" -> nodeId

  function getCrossingNodeId(p: LatLng): number {
    const k = p.lat.toFixed(7) + "," + p.lng.toFixed(7);
    const existing = crossingNodeId.get(k);
    if (existing !== undefined) return existing;
    const id = nextCrossingId--;
    crossingNodeId.set(k, id);
    return id;
  }

  // Test each segment against other segments in its cells (different edge, different way).
  // NOTE: no string-based pair dedup — redundant segment tests are ~10 arithmetic
  // ops and return null, far cheaper than storing millions of string keys (which
  // caused OOM on dense urban graphs). We use a numeric Set for EDGE-pair dedup
  // only (two edges need at most one crossing test across all their segments).
  const numEdges = graph.edges.length;
  const testedEdgePairs = new Set<number>();
  let testsDone = 0;
  const MAX_TESTS = 2_000_000; // safety cap; fallback handles the rest
  outer: for (const [, bucket] of segBuckets) {
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const s1 = bucket[i];
        const s2 = bucket[j];
        if (s1.edgeIdx === s2.edgeIdx) continue;
        const e1 = graph.edges[s1.edgeIdx];
        const e2 = graph.edges[s2.edgeIdx];
        if (e1.wayId === e2.wayId) continue; // same way, no crossing needed
        // Numeric edge-pair dedup (one int vs a ~30-char string).
        const lo = Math.min(s1.edgeIdx, s2.edgeIdx);
        const hi = Math.max(s1.edgeIdx, s2.edgeIdx);
        const pairKey = lo * numEdges + hi;
        if (testedEdgePairs.has(pairKey)) continue;
        testedEdgePairs.add(pairKey);
        testsDone++;
        if (testsDone > MAX_TESTS) break outer;
        const hit = segIntersect(s1.a, s1.b, s2.a, s2.b);
        if (!hit) continue;
        const nodeId = getCrossingNodeId(hit);
        let m1 = crossings.get(s1.edgeIdx);
        if (!m1) {
          m1 = new Map();
          crossings.set(s1.edgeIdx, m1);
        }
        let a1 = m1.get(s1.segIdx);
        if (!a1) {
          a1 = [];
          m1.set(s1.segIdx, a1);
        }
        a1.push({ tLocal: hit.t, nodeId, point: { lat: hit.lat, lng: hit.lng } });
        let m2 = crossings.get(s2.edgeIdx);
        if (!m2) {
          m2 = new Map();
          crossings.set(s2.edgeIdx, m2);
        }
        let a2 = m2.get(s2.segIdx);
        if (!a2) {
          a2 = [];
          m2.set(s2.segIdx, a2);
        }
        a2.push({ tLocal: hit.t, nodeId, point: { lat: hit.lat, lng: hit.lng } });
      }
    }
  }

  // If no crossings, return the original graph unchanged.
  if (crossings.size === 0) return graph;

  // Rebuild edges: for each edge, if it has crossings, split it into sub-edges
  // at the crossing points (in polyline order). Crossing nodes become shared.
  const newAdjacency = new Map<number, GraphEdge[]>();
  const newEdges: GraphEdge[] = [];
  const newNodes = new Map<number, GraphNode>();
  for (const [id, n] of graph.nodes) newNodes.set(id, n);

  const addEdge = (e: GraphEdge) => {
    if (!newAdjacency.has(e.from)) newAdjacency.set(e.from, []);
    if (!newAdjacency.has(e.to)) newAdjacency.set(e.to, []);
    newAdjacency.get(e.from)!.push(e);
    newAdjacency.get(e.to)!.push({ ...e, from: e.to, to: e.from });
    newEdges.push(e);
  };

  for (let ei = 0; ei < graph.edges.length; ei++) {
    const e = graph.edges[ei];
    const cm = crossings.get(ei);
    if (!cm) {
      // No crossings — keep the edge as-is.
      addEdge(e);
      continue;
    }
    // Register crossing nodes.
    for (const [, arr] of cm) {
      for (const c of arr) {
        if (!newNodes.has(c.nodeId)) {
          newNodes.set(c.nodeId, {
            id: c.nodeId,
            lat: c.point.lat,
            lng: c.point.lng,
          });
        }
      }
    }
    // Walk the edge geometry, splitting at crossings in polyline order.
    // Track the current sub-edge's start node + start point + start segment.
    let fromNode = e.from;
    let fromPoint = e.geometry[0];
    let fromSegIdx = 0; // segment index where the current sub-edge begins

    // Flatten + sort crossing events along the polyline.
    const events: { segIdx: number; tLocal: number; nodeId: number; point: LatLng }[] = [];
    for (const [segIdx, arr] of cm) {
      for (const c of arr) events.push({ segIdx, ...c });
    }
    events.sort((a, b) =>
      a.segIdx !== b.segIdx ? a.segIdx - b.segIdx : a.tLocal - b.tLocal,
    );

    for (const ev of events) {
      // Sub-edge geometry: fromPoint → (original vertices fromSegIdx+1..ev.segIdx)
      // → ev.point (the crossing on segment ev.segIdx).
      // Segment si runs e.geometry[si] → e.geometry[si+1], so e.geometry[ev.segIdx]
      // is the START of the crossing segment and is a valid intermediate vertex.
      const subGeom: LatLng[] = [fromPoint];
      for (let k = fromSegIdx + 1; k <= ev.segIdx; k++) {
        subGeom.push(e.geometry[k]);
      }
      subGeom.push(ev.point);

      let len = 0;
      for (let k = 0; k < subGeom.length - 1; k++) {
        len += haversine(subGeom[k], subGeom[k + 1]);
      }
      addEdge({
        from: fromNode,
        to: ev.nodeId,
        wayId: e.wayId,
        wayName: e.wayName,
        highway: e.highway,
        geometry: subGeom,
        length: len,
        shade: 0,
      });

      fromNode = ev.nodeId;
      fromPoint = ev.point;
      fromSegIdx = ev.segIdx;
    }

    // Final sub-edge: from the last crossing (or edge start) to e.to.
    const tailGeom: LatLng[] = [fromPoint];
    for (let k = fromSegIdx + 1; k < e.geometry.length; k++) {
      tailGeom.push(e.geometry[k]);
    }
    let tailLen = 0;
    for (let k = 0; k < tailGeom.length - 1; k++) {
      tailLen += haversine(tailGeom[k], tailGeom[k + 1]);
    }
    addEdge({
      from: fromNode,
      to: e.to,
      wayId: e.wayId,
      wayName: e.wayName,
      highway: e.highway,
      geometry: tailGeom,
      length: tailLen,
      shade: 0,
    });
  }

  return { nodes: newNodes, adjacency: newAdjacency, edges: newEdges };
}

/**
 * Merge graph nodes that are within `mergeDistM` of each other.
 *
 * OpenStreetMap frequently stores a footway and a road that physically cross as
 * two separate ways with DIFFERENT node IDs at the crossing (no shared node).
 * Topologically this disconnects the pedestrian graph even though the paths
 * connect on the ground. Proximity-based merging unions such near-coincident
 * nodes into a single logical junction, dramatically improving connectivity.
 *
 * Uses union-find + a uniform lat/lng grid for O(n) neighbor queries.
 */
export function mergeNearbyNodes(graph: RouteGraph, mergeDistM = 4): RouteGraph {
  const nodes = [...graph.nodes.values()];
  if (nodes.length === 0) return graph;

  const R_EARTH = 6378137;
  const DEG = Math.PI / 180;
  const avgLat = nodes.reduce((s, n) => s + n.lat, 0) / nodes.length;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const cellLat = mergeDistM / (R_EARTH * DEG);
  const cellLng = mergeDistM / (R_EARTH * DEG * cosLat);

  // ---- union-find ----
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let root = x;
    while (parent.get(root)! !== root) root = parent.get(root)!;
    let cur = x;
    while (parent.get(cur)! !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const n of nodes) parent.set(n.id, n.id);

  // ---- bucket nodes into a grid ----
  const grid = new Map<string, GraphNode[]>();
  const key = (lat: number, lng: number) =>
    Math.floor(lat / cellLat) + "," + Math.floor(lng / cellLng);
  for (const n of nodes) {
    const k = key(n.lat, n.lng);
    let arr = grid.get(k);
    if (!arr) {
      arr = [];
      grid.set(k, arr);
    }
    arr.push(n);
  }

  const dist2 = (a: GraphNode, b: GraphNode) => {
    const dLat = (a.lat - b.lat) * DEG;
    const dLng = (a.lng - b.lng) * DEG;
    const x = dLng * cosLat;
    const y = dLat;
    return (x * x + y * y) * R_EARTH * R_EARTH;
  };
  const thr2 = mergeDistM * mergeDistM;

  for (const [ck, bucket] of grid) {
    const [cxs, cys] = ck.split(",");
    const cx = parseInt(cxs, 10);
    const cy = parseInt(cys, 10);
    // gather candidates from 3x3 neighboring cells
    const candidates: GraphNode[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(`${cx + dx},${cy + dy}`);
        if (arr) candidates.push(...arr);
      }
    }
    for (let i = 0; i < bucket.length; i++) {
      for (let j = 0; j < candidates.length; j++) {
        const a = bucket[i];
        const b = candidates[j];
        if (a.id >= b.id) continue; // avoid double-checking pairs
        if (dist2(a, b) <= thr2) union(a.id, b.id);
      }
    }
  }

  // ---- canonical mapping + representative locations ----
  const canonical = new Map<number, number>();
  const repLoc = new Map<number, GraphNode>();
  for (const n of nodes) {
    const r = find(n.id);
    canonical.set(n.id, r);
    if (!repLoc.has(r)) repLoc.set(r, n);
  }

  // ---- rewrite edges with canonical node IDs, drop self-loops & dupes ----
  const newAdjacency = new Map<number, GraphEdge[]>();
  const newEdges: GraphEdge[] = [];
  const newNodes = new Map<number, GraphNode>();
  for (const [r, n] of repLoc) newNodes.set(r, n);

  const seen = new Set<string>();
  for (const e of graph.edges) {
    const from = canonical.get(e.from)!;
    const to = canonical.get(e.to)!;
    if (from === to) continue; // self-loop after merge
    const ek = from < to ? `${from}|${to}|${e.wayId}` : `${to}|${from}|${e.wayId}`;
    if (seen.has(ek)) continue;
    seen.add(ek);
    const ne: GraphEdge = { ...e, from, to };
    if (!newAdjacency.has(from)) newAdjacency.set(from, []);
    if (!newAdjacency.has(to)) newAdjacency.set(to, []);
    newAdjacency.get(from)!.push(ne);
    newAdjacency.get(to)!.push({ ...ne, from: to, to: from });
    newEdges.push(ne);
  }

  return { nodes: newNodes, adjacency: newAdjacency, edges: newEdges };
}

/**
 * Attach shade fractions to every edge (mutates the graph's edges) using the
 * spatial index for fast point-in-shadow queries. Optionally combines terrain
 * shadow (from a DEM grid) with building/tree shade.
 */
export function annotateShade(
  graph: RouteGraph,
  index: ShadeIndex,
  samplesPerSeg = 5,
  terrain?: { grid: import("./terrain").TerrainGrid; combine: (a: number, b: number) => number } | null,
): void {
  for (const e of graph.edges) {
    const buildingShade = shadeFractionForPolyline(e.geometry, index, samplesPerSeg);
    if (terrain) {
      const terrainShade = terrainShadeFractionForPolyline(
        e.geometry, terrain.grid, index.origin, index.sun, samplesPerSeg,
      );
      // Union: shaded if either buildings OR terrain block the sun.
      e.shade = terrain.combine(buildingShade, terrainShade);
    } else {
      e.shade = buildingShade;
    }
  }
}

/** Result of snapping a point to the graph: the nearest node + its distance. */
export interface SnapResult {
  node: GraphNode;
  /** Distance from the query point to the snapped node, in meters. */
  distance: number;
}

/**
 * Find the nearest ROUTABLE graph node (degree > 0) to a lat/lng.
 *
 * Only considers nodes that have at least one edge in the adjacency map —
 * isolated nodes (degree 0) are skipped because routing to/from them is
 * impossible. This prevents the "direct route fallback" bug where the nearest
 * node happened to be an isolated interior shape-point.
 *
 * Always returns the closest routable node (no radius cutoff). Returns null
 * only if the graph has no routable nodes.
 */
export function nearestNode(
  graph: RouteGraph,
  p: LatLng,
): SnapResult | null {
  let best: GraphNode | null = null;
  let bestD = Infinity;
  for (const n of graph.nodes.values()) {
    // Skip isolated nodes — they have no edges and routing to them is impossible.
    const edges = graph.adjacency.get(n.id);
    if (!edges || edges.length === 0) continue;
    const d = haversine(p, { lat: n.lat, lng: n.lng });
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  if (!best) return null;
  return { node: best, distance: bestD };
}

/**
 * Result of snapping a query point to the graph: the node to route from/to,
 * plus the distance and (for edge-snaps) the virtual node + edges to add.
 */
export interface EdgeSnapResult extends SnapResult {
  /** If this was an edge-snap, the virtual node + edges to insert into the graph. */
  virtualNode?: GraphNode;
  virtualEdges?: GraphEdge[];
  /** The edges that were split (should be removed/replaced). */
  replacedEdgeIds?: number[];
  /** Whether this was a node-snap (false) or edge-snap (true). */
  edgeSnap: boolean;
}

/**
 * Project a point onto a line segment (a→b) in lat/lng space.
 * Returns the projection point + parameter t in [0,1].
 */
function projectToSegment(p: LatLng, a: LatLng, b: LatLng): { point: LatLng; t: number } {
  const dx = b.lng - a.lng;
  const dy = b.lat - a.lat;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-18) return { point: a, t: 0 };
  let t = ((p.lng - a.lng) * dx + (p.lat - a.lat) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return { point: { lat: a.lat + t * dy, lng: a.lng + t * dx }, t };
}

/** Squared distance in meters (approximate, fine for snapping). */
function dist2Meters(a: LatLng, b: LatLng): number {
  const R = 6378137;
  const DEG = Math.PI / 180;
  const avgLat = (a.lat + b.lat) / 2;
  const cosLat = Math.max(0.1, Math.cos(avgLat * DEG));
  const dLat = (a.lat - b.lat) * DEG * R;
  const dLng = (a.lng - b.lng) * DEG * R * cosLat;
  return dLat * dLat + dLng * dLng;
}

/**
 * Snap a point to the graph: find the nearest edge, project the point onto it,
 * create a virtual junction node at the projection, and split the edge.
 *
 * This is the OSRM/Valhalla approach — it handles cases where the nearest node
 * is far but a street passes close by. Falls back to nearest-node snapping if
 * no edge is close enough.
 *
 * Mutates the graph: adds the virtual node + split edges, removes the original
 * edge. Returns the snap result with the virtual node.
 */
export function snapToEdge(
  graph: RouteGraph,
  p: LatLng,
  shadeIndex: import("./shade").ShadeIndex,
  maxEdgeDist = 200,
): EdgeSnapResult {
  // First try node-snapping (cheaper, and exact if the point is near a junction).
  const nodeSnap = nearestNode(graph, p);
  if (nodeSnap && nodeSnap.distance < 15) {
    // Very close to a node — just use it.
    return { ...nodeSnap, edgeSnap: false };
  }

  // Find the nearest edge segment.
  let bestEdge: GraphEdge | null = null;
  let bestEdgeIdx = -1;
  let bestSegIdx = -1;
  let bestProj: { point: LatLng; t: number } | null = null;
  let bestDist = maxEdgeDist; // meters

  for (let ei = 0; ei < graph.edges.length; ei++) {
    const e = graph.edges[ei];
    for (let si = 0; si < e.geometry.length - 1; si++) {
      const a = e.geometry[si];
      const b = e.geometry[si + 1];
      const proj = projectToSegment(p, a, b);
      const d = Math.sqrt(dist2Meters(p, proj.point));
      if (d < bestDist) {
        bestDist = d;
        bestEdge = e;
        bestEdgeIdx = ei;
        bestSegIdx = si;
        bestProj = proj;
      }
    }
  }

  // If no edge is close enough, fall back to the nearest node.
  if (!bestEdge || !bestProj) {
    if (nodeSnap) return { ...nodeSnap, edgeSnap: false };
    return { node: { id: 0, lat: p.lat, lng: p.lng }, distance: 0, edgeSnap: false };
  }

  // Create a virtual node at the projection point.
  // Use a negative ID to avoid collisions with OSM node IDs.
  const virtualId = -Math.floor(Math.random() * 1e9) - 2;
  const virtualNode: GraphNode = { id: virtualId, lat: bestProj.point.lat, lng: bestProj.point.lng };

  // Build the split edges: original edge → virtual node → two sub-edges.
  const orig = bestEdge;
  const segIdx = bestSegIdx;
  const t = bestProj.t;

  // Geometry for the two sub-edges:
  //   part A: orig.geometry[0..segIdx] + projection
  //   part B: projection + orig.geometry[segIdx+1..end]
  const geomA: LatLng[] = [];
  for (let i = 0; i <= segIdx; i++) geomA.push(orig.geometry[i]);
  geomA.push(bestProj.point);
  const geomB: LatLng[] = [bestProj.point];
  for (let i = segIdx + 1; i < orig.geometry.length; i++) geomB.push(orig.geometry[i]);

  // Compute lengths + shade for sub-edges.
  let lenA = 0;
  for (let i = 0; i < geomA.length - 1; i++) lenA += haversine(geomA[i], geomA[i + 1]);
  let lenB = 0;
  for (let i = 0; i < geomB.length - 1; i++) lenB += haversine(geomB[i], geomB[i + 1]);
  const shadeA = shadeFractionForPolyline(geomA, shadeIndex, 3);
  const shadeB = shadeFractionForPolyline(geomB, shadeIndex, 3);

  const subA: GraphEdge = {
    from: orig.from,
    to: virtualId,
    wayId: orig.wayId,
    wayName: orig.wayName,
    highway: orig.highway,
    geometry: geomA,
    length: lenA,
    shade: shadeA,
  };
  const subB: GraphEdge = {
    from: virtualId,
    to: orig.to,
    wayId: orig.wayId,
    wayName: orig.wayName,
    highway: orig.highway,
    geometry: geomB,
    length: lenB,
    shade: shadeB,
  };
  void t;

  // Mutate the graph: remove the original edge, add the virtual node + sub-edges.
  // Remove original edge from adjacency (both directions).
  const origFromAdj = graph.adjacency.get(orig.from);
  if (origFromAdj) {
    graph.adjacency.set(orig.from, origFromAdj.filter((e) => !(e.from === orig.from && e.to === orig.to && e.wayId === orig.wayId)));
  }
  const origToAdj = graph.adjacency.get(orig.to);
  if (origToAdj) {
    graph.adjacency.set(orig.to, origToAdj.filter((e) => !(e.from === orig.to && e.to === orig.from && e.wayId === orig.wayId)));
  }
  // Remove from edges array.
  graph.edges.splice(bestEdgeIdx, 1);

  // Add virtual node.
  graph.nodes.set(virtualId, virtualNode);

  // Add sub-edges (both directions).
  const addDirected = (e: GraphEdge) => {
    if (!graph.adjacency.has(e.from)) graph.adjacency.set(e.from, []);
    graph.adjacency.get(e.from)!.push(e);
  };
  addDirected(subA);
  addDirected(subB);
  addDirected({ ...subA, from: subA.to, to: subA.from });
  addDirected({ ...subB, from: subB.to, to: subB.from });
  graph.edges.push(subA, subB);

  return {
    node: virtualNode,
    distance: bestDist,
    virtualNode,
    virtualEdges: [subA, subB],
    replacedEdgeIds: [bestEdgeIdx],
    edgeSnap: true,
  };
}

/**
 * Find the K nearest routable nodes to a lat/lng.
 * Used for multi-node BFS: snapping to several candidates on each side.
 */
export function nearestNodes(
  graph: RouteGraph,
  p: LatLng,
  k: number,
  maxDist = 500,
): SnapResult[] {
  const candidates: SnapResult[] = [];
  for (const n of graph.nodes.values()) {
    const edges = graph.adjacency.get(n.id);
    if (!edges || edges.length === 0) continue;
    const d = haversine(p, { lat: n.lat, lng: n.lng });
    if (d <= maxDist) candidates.push({ node: n, distance: d });
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.slice(0, k);
}

/**
 * Multi-node bidirectional BFS: find the shortest path from any of the origin
 * candidate nodes to any of the destination candidate nodes.
 *
 * Runs Dijkstra from all origin candidates simultaneously (multi-source), and
 * stops when any destination candidate is reached. Returns the path edges.
 */
export function dijkstraMultiSource(
  graph: RouteGraph,
  originNodeIds: number[],
  destNodeIds: number[],
  alpha: number,
): { path: number[]; edges: GraphEdge[] } | null {
  if (originNodeIds.length === 0 || destNodeIds.length === 0) return null;
  const destSet = new Set(destNodeIds);

  const dist = new Map<number, number>();
  const prev = new Map<number, { node: number; edge: GraphEdge } | null>();
  const heap: { id: number; cost: number }[] = [];
  const push = (n: { id: number; cost: number }) => {
    heap.push(n);
    heap.sort((a, b) => a.cost - b.cost);
  };

  // Multi-source init: all origin nodes start at cost 0.
  for (const id of originNodeIds) {
    dist.set(id, 0);
    prev.set(id, null);
    push({ id, cost: 0 });
  }

  while (heap.length) {
    const cur = heap.shift()!;
    if (destSet.has(cur.id)) {
      // Reached a destination — reconstruct path.
      const path: number[] = [];
      const usedEdges: GraphEdge[] = [];
      let curNode: number | null = cur.id;
      while (curNode !== null && curNode !== undefined) {
        path.unshift(curNode);
        const p = prev.get(curNode);
        if (p && p.edge) usedEdges.unshift(p.edge);
        curNode = p ? p.node : null;
        if (curNode === null) break;
      }
      return { path, edges: usedEdges };
    }
    const curDist = dist.get(cur.id) ?? Infinity;
    if (cur.cost > curDist) continue;
    const neighbors = graph.adjacency.get(cur.id) ?? [];
    for (const e of neighbors) {
      const a = Math.max(0, Math.min(0.85, alpha));
      const cost = e.length * (1 - a * e.shade);
      const nd = curDist + cost;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, { node: cur.id, edge: e });
        push({ id: e.to, cost: nd });
      }
    }
  }
  return null;
}

/**
 * Find a street name for the node by looking at adjacent edges' way names.
 * Returns the first non-null way name, or null if none.
 */
export function streetNameAtNode(graph: RouteGraph, nodeId: number): string | null {
  const edges = graph.adjacency.get(nodeId);
  if (!edges) return null;
  for (const e of edges) {
    if (e.wayName) return e.wayName;
  }
  return null;
}

/** Min-heap-based Dijkstra. */
interface HeapNode {
  id: number;
  cost: number;
}
function dijkstra(
  graph: RouteGraph,
  startId: number,
  endId: number,
  alpha: number,
): { path: number[]; edges: GraphEdge[] } | null {
  const dist = new Map<number, number>();
  const prev = new Map<number, { node: number; edge: GraphEdge } | null>();
  const heap: HeapNode[] = [];
  const push = (n: HeapNode) => {
    heap.push(n);
    heap.sort((a, b) => a.cost - b.cost); // small graphs; simple sort is fine
  };
  dist.set(startId, 0);
  prev.set(startId, null);
  push({ id: startId, cost: 0 });

  while (heap.length) {
    const cur = heap.shift()!;
    if (cur.id === endId) break;
    const curDist = dist.get(cur.id) ?? Infinity;
    if (cur.cost > curDist) continue;
    const neighbors = graph.adjacency.get(cur.id) ?? [];
    for (const e of neighbors) {
      const a = Math.max(0, Math.min(0.85, alpha));
      const cost = e.length * (1 - a * e.shade);
      const nd = curDist + cost;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, { node: cur.id, edge: e });
        push({ id: e.to, cost: nd });
      }
    }
  }

  if (!prev.has(endId) && startId !== endId) return null;
  // reconstruct
  const path: number[] = [];
  const usedEdges: GraphEdge[] = [];
  let cur: number | null = endId;
  while (cur !== null && cur !== undefined) {
    path.unshift(cur);
    const p = prev.get(cur);
    if (p && p.edge) usedEdges.unshift(p.edge);
    cur = p ? p.node : null;
    if (cur === null) break;
  }
  if (path[0] !== startId) return null;
  return { path, edges: usedEdges };
}

function turnType(delta: number): RouteStep["type"] {
  const d = normalizeDelta(delta);
  if (Math.abs(d) < 15) return "straight";
  if (d >= 15 && d < 45) return "slight_right";
  if (d >= 45 && d < 120) return "right";
  if (d >= 120) return "sharp_right";
  if (d <= -15 && d > -45) return "slight_left";
  if (d <= -45 && d > -120) return "left";
  if (d <= -120) return "sharp_left";
  return "straight";
}

function instructionText(
  type: RouteStep["type"],
  street: string | null,
): string {
  const onto = street ? ` onto ${street}` : "";
  const ontoPath = street ? ` onto ${street}` : " onto the path";
  switch (type) {
    case "depart":
      return `Head out${street ? ` along ${street}` : ""}`;
    case "arrive":
      return "Arrive at your destination";
    case "straight":
      return `Continue straight${onto}`;
    case "slight_left":
      return `Bear left${onto}`;
    case "slight_right":
      return `Bear right${onto}`;
    case "left":
      return `Turn left${onto}`;
    case "right":
      return `Turn right${onto}`;
    case "sharp_left":
      return `Sharp left${onto}`;
    case "sharp_right":
      return `Sharp right${onto}`;
    case "uturn":
      return `U-turn${ontoPath}`;
  }
}

/**
 * Generate a RouteResult from a list of edges (the path).
 */
export function buildRouteResult(edges: GraphEdge[]): RouteResult {
  const steps: RouteStep[] = [];
  let totalDistance = 0;
  let totalShaded = 0;
  const geometry: LatLng[] = [];

  if (edges.length === 0) {
    return {
      steps: [],
      geometry: [],
      distance: 0,
      shadedDistance: 0,
      shadeFraction: 0,
      durationMin: 0,
      nodeCount: 0,
    };
  }

  // Group consecutive edges by wayId (and matching name) into steps.
  const groups: GraphEdge[][] = [];
  let cur: GraphEdge[] = [edges[0]];
  for (let i = 1; i < edges.length; i++) {
    const prev = edges[i - 1];
    const e = edges[i];
    const sameWay = e.wayId === prev.wayId;
    const sameName =
      (e.wayName ?? null) === (prev.wayName ?? null) ||
      (!e.wayName && !prev.wayName);
    if (sameWay && sameName) {
      cur.push(e);
    } else {
      groups.push(cur);
      cur = [e];
    }
  }
  groups.push(cur);

  // Build geometry
  for (const g of groups) {
    for (const e of g) {
      if (geometry.length === 0) geometry.push(...e.geometry);
      else geometry.push(...e.geometry.slice(1));
    }
  }

  // Depart step
  const firstGroup = groups[0];
  const firstEdge = firstGroup[0];
  const firstGeom = firstEdge.geometry;
  const departBearing =
    firstGeom.length >= 2 ? bearing(firstGeom[0], firstGeom[1]) : 0;
  const departStreet = firstEdge.wayName;

  // Merge each group into a step
  let prevBearing = departBearing;
  let isFirst = true;

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    // combine geometry of group
    const ggeom: LatLng[] = [];
    for (let k = 0; k < g.length; k++) {
      if (ggeom.length === 0) ggeom.push(...g[k].geometry);
      else ggeom.push(...g[k].geometry.slice(1));
    }
    let dist = 0;
    let shaded = 0;
    for (const e of g) {
      dist += e.length;
      shaded += e.length * e.shade;
    }
    const shade = dist > 0 ? shaded / dist : 0;
    const start = ggeom[0];
    const end = ggeom[ggeom.length - 1];
    const firstSegBearing =
      ggeom.length >= 2 ? bearing(ggeom[0], ggeom[1]) : prevBearing;

    let type: RouteStep["type"];
    if (isFirst) {
      type = "depart";
      isFirst = false;
    } else {
      type = turnType(firstSegBearing - prevBearing);
    }
    const lastSegBearing =
      ggeom.length >= 2
        ? bearing(ggeom[ggeom.length - 2], ggeom[ggeom.length - 1])
        : firstSegBearing;
    prevBearing = lastSegBearing;

    steps.push({
      instruction: instructionText(type, g[0].wayName),
      type,
      street: g[0].wayName,
      highway: g[0].highway,
      distance: dist,
      shade,
      geometry: ggeom,
      start,
      end,
    });
    totalDistance += dist;
    totalShaded += shaded;
  }

  // Arrive step
  steps.push({
    instruction: "Arrive at your destination",
    type: "arrive",
    street: null,
    highway: "",
    distance: 0,
    shade: 0,
    geometry: [],
    start: geometry[geometry.length - 1],
    end: geometry[geometry.length - 1],
  });

  // Merge noisy sub-threshold steps (< 12 m, non-depart, non-arrive) into the
  // previous step so turn-by-turn isn't littered with 2–5 m connectors.
  const TINY_M = 12;
  const merged: RouteStep[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (
      s.type !== "depart" &&
      s.type !== "arrive" &&
      s.distance < TINY_M &&
      merged.length > 0 &&
      merged[merged.length - 1].type !== "arrive"
    ) {
      const prev = merged[merged.length - 1];
      const prevDist = prev.distance;
      const newDist = prevDist + s.distance;
      prev.shade =
        newDist > 0
          ? (prev.shade * prevDist + s.shade * s.distance) / newDist
          : prev.shade;
      prev.distance = newDist;
      if (s.geometry.length > 1) {
        prev.geometry = prev.geometry.concat(s.geometry.slice(1));
      }
      prev.end = s.end;
    } else {
      merged.push(s);
    }
  }

  return {
    steps: merged,
    geometry,
    distance: totalDistance,
    shadedDistance: totalShaded,
    shadeFraction: totalDistance > 0 ? totalShaded / totalDistance : 0,
    durationMin: totalDistance / WALK_SPEED / 60,
    nodeCount: edges.length + 1,
  };
}

export interface RouteOptions {
  alpha: number; // shade preference [0, 0.85]
}

/**
 * Compute a shade-aware route. Falls back to shortest path if the shade route
 * is infeasible. Returns null when no route exists between the snapped nodes.
 */
export function routeShadeAware(
  graph: RouteGraph,
  originNode: GraphNode,
  destNode: GraphNode,
  opts: RouteOptions,
): RouteResult | null {
  const res = dijkstra(graph, originNode.id, destNode.id, opts.alpha);
  if (!res) {
    // try shortest path as a fallback
    const sp = dijkstra(graph, originNode.id, destNode.id, 0);
    if (!sp) return null;
    return buildRouteResult(sp.edges);
  }
  return buildRouteResult(res.edges);
}

/** Compute the pure shortest path (alpha=0) for comparison. */
export function routeShortest(
  graph: RouteGraph,
  originNode: GraphNode,
  destNode: GraphNode,
): RouteResult | null {
  const res = dijkstra(graph, originNode.id, destNode.id, 0);
  if (!res) return null;
  return buildRouteResult(res.edges);
}

/**
 * Multi-node shade-aware routing: finds the best shade route from ANY of the
 * origin candidate nodes to ANY of the destination candidate nodes.
 *
 * Uses multi-source Dijkstra (all origin nodes start at cost 0). Falls back to
 * multi-source shortest path if the shade route is infeasible.
 */
export function routeShadeAwareMulti(
  graph: RouteGraph,
  originNodeIds: number[],
  destNodeIds: number[],
  opts: RouteOptions,
): RouteResult | null {
  const res = dijkstraMultiSource(graph, originNodeIds, destNodeIds, opts.alpha);
  if (!res) {
    // try shortest path as a fallback
    const sp = dijkstraMultiSource(graph, originNodeIds, destNodeIds, 0);
    if (!sp) return null;
    return buildRouteResult(sp.edges);
  }
  return buildRouteResult(res.edges);
}

/** Multi-node pure shortest path (alpha=0) for comparison. */
export function routeShortestMulti(
  graph: RouteGraph,
  originNodeIds: number[],
  destNodeIds: number[],
): RouteResult | null {
  const res = dijkstraMultiSource(graph, originNodeIds, destNodeIds, 0);
  if (!res) return null;
  return buildRouteResult(res.edges);
}

/**
 * Build a straight-line "direct" fallback route from origin to destination,
 * with shade computed along it using whatever building data we have.
 *
 * Used when the pedestrian graph can't connect the endpoints (e.g. park
 * interiors, footways not linked to roads in OSM, or points outside the
 * fetched network). Guarantees the user always gets a usable, shade-annotated
 * route.
 */
export function buildDirectRoute(
  origin: LatLng,
  destination: LatLng,
  index: ShadeIndex,
): RouteResult {
  const total = haversine(origin, destination);
  // Subdivide the straight line for shade sampling (~1 point every 15 m).
  const subdivisions = Math.max(8, Math.ceil(total / 15));
  const geometry: LatLng[] = [];
  for (let i = 0; i <= subdivisions; i++) {
    const t = i / subdivisions;
    geometry.push(lerpLatLng(origin, destination, t));
  }
  const shade = shadeFractionForPolyline(geometry, index, 3);
  const dir = compassDir(bearing(origin, destination));

  return {
    steps: [
      {
        instruction: `Head ${dir} directly toward your destination`,
        type: "depart",
        street: null,
        highway: "direct",
        distance: total,
        shade,
        geometry,
        start: origin,
        end: destination,
      },
      {
        instruction: "Arrive at your destination",
        type: "arrive",
        street: null,
        highway: "",
        distance: 0,
        shade: 0,
        geometry: [],
        start: destination,
        end: destination,
      },
    ],
    geometry,
    distance: total,
    shadedDistance: total * shade,
    shadeFraction: shade,
    durationMin: total / WALK_SPEED / 60,
    nodeCount: 2,
    isFallback: true,
  };
}

/**
 * Create a synthetic "access" edge: a straight-line segment from a true
 * start/end point to its snapped graph node, with shade computed along it.
 *
 * This is how production routers (OSRM, GraphHopper, Valhalla) handle points
 * that don't sit exactly on a street — they add an "approach" edge from the
 * query point to the nearest routable node.
 */
function makeAccessEdge(
  from: LatLng,
  toNode: GraphNode,
  shadeIndex: ShadeIndex,
  wayName: string | null,
): GraphEdge {
  const to: LatLng = { lat: toNode.lat, lng: toNode.lng };
  const length = haversine(from, to);
  const shade = shadeFractionForPolyline([from, to], shadeIndex, 5);
  return {
    from: -1, // synthetic — not a real graph node
    to: toNode.id,
    wayId: -1,
    wayName,
    highway: "access",
    geometry: [from, to],
    length,
    shade,
  };
}

/**
 * Wrap a route-between-nodes result by prepending an access segment from the
 * true origin to the snapped origin node, and appending an access segment from
 * the snapped destination node to the true destination.
 *
 * The access segments have shade computed along them and are included in the
 * total distance / shade fraction / duration. They appear as "Head to [street]
 * to start" and "Arrive" steps in the directions.
 */
export function withAccessSegments(
  route: RouteResult,
  trueOrigin: LatLng,
  trueDest: LatLng,
  originNode: GraphNode,
  destNode: GraphNode,
  shadeIndex: ShadeIndex,
  originStreetName: string | null,
  destStreetName: string | null,
): RouteResult {
  // Build access edges
  const originAccess = makeAccessEdge(trueOrigin, originNode, shadeIndex, originStreetName);
  const destAccess = makeAccessEdge(trueDest, destNode, shadeIndex, destStreetName);

  // Reconstruct the full geometry: origin → originNode → ...route... → destNode → dest
  const fullGeometry: LatLng[] = [trueOrigin];
  // The route geometry starts at originNode; skip its first point (== originNode)
  // to avoid duplication, since originAccess already ends there.
  for (const p of route.geometry) {
    if (
      fullGeometry.length > 0 &&
      Math.abs(p.lat - fullGeometry[fullGeometry.length - 1].lat) < 1e-9 &&
      Math.abs(p.lng - fullGeometry[fullGeometry.length - 1].lng) < 1e-9
    ) {
      continue; // skip duplicate
    }
    fullGeometry.push(p);
  }
  // Append dest access (skip its first point if it duplicates destNode)
  const destAccessStart = destAccess.geometry[0]; // trueDest
  const destAccessEnd = destAccess.geometry[1]; // destNode
  // Actually destAccess goes trueDest → destNode, but we want destNode → trueDest
  // So we reverse it for the geometry.
  if (
    fullGeometry.length > 0 &&
    Math.abs(destAccessEnd.lat - fullGeometry[fullGeometry.length - 1].lat) < 1e-9 &&
    Math.abs(destAccessEnd.lng - fullGeometry[fullGeometry.length - 1].lng) < 1e-9
  ) {
    // destNode already in geometry, just add trueDest
    fullGeometry.push(destAccessStart);
  } else {
    fullGeometry.push(destAccessEnd);
    fullGeometry.push(destAccessStart);
  }

  // Build steps: access-depart + route-steps + access-arrive
  const steps: RouteStep[] = [];

  // Origin access step
  const originAccessDir = compassDir(bearing(trueOrigin, { lat: originNode.lat, lng: originNode.lng }));
  steps.push({
    instruction: originStreetName
      ? `Head ${originAccessDir} to ${originStreetName} to start`
      : `Head ${originAccessDir} to the nearest street to start`,
    type: "depart",
    street: originStreetName,
    highway: "access",
    distance: originAccess.length,
    shade: originAccess.shade,
    geometry: [trueOrigin, { lat: originNode.lat, lng: originNode.lng }],
    start: trueOrigin,
    end: { lat: originNode.lat, lng: originNode.lng },
  });

  // Route steps (skip the first "depart" since we replaced it, and skip the last "arrive")
  for (const s of route.steps) {
    if (s.type === "depart") continue; // replaced by access depart
    if (s.type === "arrive") continue; // replaced by access arrive
    steps.push(s);
  }

  // Destination access step
  steps.push({
    instruction: destStreetName
      ? `Continue to ${destStreetName}, then arrive`
      : "Continue to your destination",
    type: "arrive",
    street: destStreetName,
    highway: "access",
    distance: destAccess.length,
    shade: destAccess.shade,
    geometry: [{ lat: destNode.lat, lng: destNode.lng }, trueDest],
    start: { lat: destNode.lat, lng: destNode.lng },
    end: trueDest,
  });

  // Recompute totals
  let totalDistance = originAccess.length + route.distance + destAccess.length;
  let totalShaded =
    originAccess.length * originAccess.shade +
    route.shadedDistance +
    destAccess.length * destAccess.shade;

  return {
    steps,
    geometry: fullGeometry,
    distance: totalDistance,
    shadedDistance: totalShaded,
    shadeFraction: totalDistance > 0 ? totalShaded / totalDistance : 0,
    durationMin: totalDistance / WALK_SPEED / 60,
    nodeCount: route.nodeCount + 2,
  };
}

/** Re-export OsmWay type for convenience. */
export type { OsmWay };
