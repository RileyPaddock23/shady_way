/**
 * shade.ts — Shadow & shade calculation engine for ShadeWalk.
 *
 * Given a set of building footprints (with heights) and a sun position, this
 * module:
 *   1. Projects each building into a 2D ground "shadow polygon" using the
 *      silhouette-extrusion method (robust for simple OSM footprints).
 *   2. Samples points along each road segment and tests them against all
 *      shadow polygons (with bbox acceleration) to produce a shade fraction
 *      in [0,1] per segment (0 = full sun, 1 = full shade).
 */

import type { LatLng, XY } from "./geo";
import { toMeters, ensureCCW, ringBBox, pointInPolygon } from "./geo";
import type { SunPosition } from "./solar";
import { shadowLengthForHeight } from "./solar";
import type { BuildingFootprint, TreePoint, TreeRow } from "./osm";

const MAX_SHADOW_LENGTH = 200; // meters — cap absurdly long low-sun shadows
const MIN_SUN_ALTITUDE = 2; // degrees — below this, treat as full shade
const TREE_SEG_M = 3; // meters — sampling interval for tree_row shade

export interface ShadowPolygon {
  /** Polygon ring in local meters. */
  ring: XY[];
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
  buildingId: number;
  /** The original footprint in local meters (a point inside a building is also shaded). */
  footprintRing: XY[];
  footprintBBox: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface PreparedBuilding {
  buildingId: number;
  footprintRing: XY[];
  footprintBBox: { minX: number; minY: number; maxX: number; maxY: number };
  height: number;
  shadow: ShadowPolygon | null;
}

/**
 * Compute the ground shadow polygon for a single building footprint.
 * Uses the silhouette-extrusion method: walk the (CCW) polygon; vertices on a
 * shadow-casting edge are projected by the shadow displacement vector, lit
 * vertices stay put, and transitions insert connecting "side" edges. This
 * yields the exact swept region for simple (convex or mildly concave) rings.
 */
export function computeShadowPolygon(
  footprintLatlng: LatLng[],
  height: number,
  sun: SunPosition,
  origin: LatLng,
): ShadowPolygon | null {
  if (!sun.isDaytime) return null; // night: handled as full shade globally
  if (footprintLatlng.length < 4) return null;

  // Project footprint into local meters.
  let ring = footprintLatlng.map((p) => toMeters(origin, p));
  // Drop the duplicate closing vertex for processing.
  if (
    ring.length > 1 &&
    ring[0].x === ring[ring.length - 1].x &&
    ring[0].y === ring[ring.length - 1].y
  ) {
    ring = ring.slice(0, -1);
  }
  if (ring.length < 3) return null;
  ensureCCW(ring);

  // Shadow displacement vector D = shadowVector * L.
  const L = Math.min(
    MAX_SHADOW_LENGTH,
    shadowLengthForHeight(height, sun.altitude),
  );
  if (!Number.isFinite(L) || L <= 0) return null;
  const Dx = sun.shadowVector.x * L;
  const Dy = sun.shadowVector.y * L;

  const n = ring.length;
  // For each directed edge i->i+1, outward normal (CCW => right normal outward)
  // is (ey, -ex). Edge casts shadow when normal · shadowVector > 0.
  const casting: boolean[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    // outward normal (right-hand) for CCW polygon
    const nx = ey;
    const ny = -ex;
    const dot = nx * sun.shadowVector.x + ny * sun.shadowVector.y;
    casting[i] = dot > 1e-9;
  }

  const shadowRing: XY[] = [];
  for (let i = 0; i < n; i++) {
    const incomingCasting = casting[(i - 1 + n) % n];
    const outgoingCasting = casting[i];
    const v = ring[i];
    const vProj = { x: v.x + Dx, y: v.y + Dy };

    if (incomingCasting && outgoingCasting) {
      shadowRing.push(vProj);
    } else if (!incomingCasting && !outgoingCasting) {
      shadowRing.push(v);
    } else if (!incomingCasting && outgoingCasting) {
      // lit -> casting: original then projected
      shadowRing.push(v);
      shadowRing.push(vProj);
    } else {
      // casting -> lit: projected then original
      shadowRing.push(vProj);
      shadowRing.push(v);
    }
  }
  if (shadowRing.length < 3) return null;

  // Close the ring.
  shadowRing.push(shadowRing[0]);

  return {
    ring: shadowRing,
    bbox: ringBBox(shadowRing, 1),
    buildingId: -1,
    footprintRing: ring.concat([ring[0]]),
    footprintBBox: ringBBox(ring, 0),
  };
}

/**
 * Prepare all buildings: project footprints to meters and compute shadows.
 */
export function prepareBuildings(
  buildings: BuildingFootprint[],
  sun: SunPosition,
  origin: LatLng,
): PreparedBuilding[] {
  const out: PreparedBuilding[] = [];
  for (const b of buildings) {
    const footprintRing = b.ring.map((p) => toMeters(origin, p));
    const closed = footprintRing.concat([footprintRing[0]]);
    const shadow = computeShadowPolygon(b.ring, b.height, sun, origin);
    if (shadow) shadow.buildingId = b.id;
    out.push({
      buildingId: b.id,
      footprintRing: closed,
      footprintBBox: ringBBox(footprintRing, 0),
      height: b.height,
      shadow,
    });
  }
  return out;
}

/**
 * A tree canopy modeled as a shade-casting disk. The shadow is the canopy disk
 * (radius r) displaced by the shadow vector scaled to the canopy height, unioned
 * with the canopy disk itself (a point under the tree is always shaded).
 */
export interface PreparedTree {
  /** Center in local meters (canopy center). */
  center: XY;
  /** Canopy radius in meters. */
  radius: number;
  /** Shadow center (center displaced by shadow vector * L). */
  shadowCenter: XY;
  /** Shadow radius (same as canopy radius — canopy disks don't widen). */
  shadowRadius: number;
  /** Whether this tree casts a meaningful shadow (sun above threshold). */
  hasShadow: boolean;
}

/**
 * Uniform-grid spatial index over building footprints + shadow polygons + tree
 * canopies. Enables O(1)-ish point-in-shadow queries instead of scanning every
 * object.
 */
export interface ShadeIndex {
  buildings: PreparedBuilding[];
  trees: PreparedTree[];
  cellSize: number;
  /** Grid mapping cell-key → list of { type: 'b'|'t', idx } entries. */
  grid: Map<string, Array<{ t: "b" | "r"; i: number }>>;
  origin: LatLng;
  sun: SunPosition;
}

const SHADE_CELL = 30; // meters

/**
 * Prepare a single tree: compute its canopy center and shadow center in local meters.
 */
function prepareTree(tree: TreePoint, sun: SunPosition, origin: LatLng): PreparedTree {
  const c = toMeters(origin, { lat: tree.lat, lng: tree.lng });
  const L = Math.min(MAX_SHADOW_LENGTH, shadowLengthForHeight(tree.height, sun.altitude));
  const hasShadow = sun.isDaytime && sun.altitude >= MIN_SUN_ALTITUDE && Number.isFinite(L) && L > 0;
  const sc = hasShadow
    ? { x: c.x + sun.shadowVector.x * L, y: c.y + sun.shadowVector.y * L }
    : c;
  return { center: c, radius: tree.radius, shadowCenter: sc, shadowRadius: tree.radius, hasShadow };
}

/**
 * Expand a PreparedTree for a tree_row: sample the row polyline at TREE_SEG_M
 * intervals and create a canopy disk at each sample point.
 */
function prepareTreeRow(row: TreeRow, sun: SunPosition, origin: LatLng): PreparedTree[] {
  if (row.geometry.length === 0) return [];
  const pts = row.geometry.map((p) => toMeters(origin, p));
  const out: PreparedTree[] = [];
  const L = Math.min(MAX_SHADOW_LENGTH, shadowLengthForHeight(row.height, sun.altitude));
  const hasShadow = sun.isDaytime && sun.altitude >= MIN_SUN_ALTITUDE && Number.isFinite(L) && L > 0;
  const dx = sun.shadowVector.x * L;
  const dy = sun.shadowVector.y * L;
  // Walk the polyline, sampling at TREE_SEG_M intervals
  let distAcc = 0;
  let segIdx = 0;
  let segRemaining = TREE_SEG_M;
  let cur = pts[0];
  while (segIdx < pts.length - 1) {
    const next = pts[segIdx + 1];
    const segLen = Math.hypot(next.x - cur.x, next.y - cur.y);
    if (segLen < 1e-6) {
      segIdx++;
      cur = next;
      continue;
    }
    if (segLen >= segRemaining) {
      // advance to the sample point
      const t = segRemaining / segLen;
      const sx = cur.x + (next.x - cur.x) * t;
      const sy = cur.y + (next.y - cur.y) * t;
      const sc = hasShadow ? { x: sx + dx, y: sy + dy } : { x: sx, y: sy };
      out.push({ center: { x: sx, y: sy }, radius: row.radius, shadowCenter: sc, shadowRadius: row.radius, hasShadow });
      cur = { x: sx, y: sy };
      segRemaining = TREE_SEG_M;
    } else {
      segRemaining -= segLen;
      segIdx++;
      cur = next;
    }
    void distAcc;
  }
  // Always include the last point
  const last = pts[pts.length - 1];
  const sc = hasShadow ? { x: last.x + dx, y: last.y + dy } : { x: last.x, y: last.y };
  out.push({ center: last, radius: row.radius, shadowCenter: sc, shadowRadius: row.radius, hasShadow });
  return out;
}

export function buildShadeIndex(
  buildings: BuildingFootprint[],
  sun: SunPosition,
  origin: LatLng,
  trees: TreePoint[] = [],
  treeRows: TreeRow[] = [],
): ShadeIndex {
  const prepared = prepareBuildings(buildings, sun, origin);
  // Prepare trees (point trees + tree_rows expanded into canopy disks)
  const preparedTrees: PreparedTree[] = [];
  for (const t of trees) preparedTrees.push(prepareTree(t, sun, origin));
  for (const r of treeRows) preparedTrees.push(...prepareTreeRow(r, sun, origin));

  const cellSize = SHADE_CELL;
  const grid = new Map<string, Array<{ t: "b" | "r"; i: number }>>();

  const insert = (minX: number, minY: number, maxX: number, maxY: number, entry: { t: "b" | "r"; i: number }) => {
    const x0 = Math.floor(minX / cellSize);
    const x1 = Math.floor(maxX / cellSize);
    const y0 = Math.floor(minY / cellSize);
    const y1 = Math.floor(maxY / cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = cx + "," + cy;
        let arr = grid.get(k);
        if (!arr) {
          arr = [];
          grid.set(k, arr);
        }
        arr.push(entry);
      }
    }
  };

  // Insert buildings (footprint bbox + shadow bbox)
  for (let i = 0; i < prepared.length; i++) {
    const b = prepared[i];
    const fb = b.footprintBBox;
    const sb = b.shadow?.bbox;
    const minX = Math.min(fb.minX, sb?.minX ?? Infinity);
    const minY = Math.min(fb.minY, sb?.minY ?? Infinity);
    const maxX = Math.max(fb.maxX, sb?.maxX ?? -Infinity);
    const maxY = Math.max(fb.maxY, sb?.maxY ?? -Infinity);
    if (!Number.isFinite(minX)) continue;
    insert(minX, minY, maxX, maxY, { t: "b", i });
  }
  // Insert trees (canopy disk + shadow disk)
  for (let i = 0; i < preparedTrees.length; i++) {
    const tr = preparedTrees[i];
    const r = tr.radius;
    insert(
      tr.center.x - r, tr.center.y - r, tr.center.x + r, tr.center.y + r,
      { t: "r", i },
    );
    if (tr.hasShadow) {
      insert(
        tr.shadowCenter.x - r, tr.shadowCenter.y - r,
        tr.shadowCenter.x + r, tr.shadowCenter.y + r,
        { t: "r", i },
      );
    }
  }

  return { buildings: prepared, trees: preparedTrees, cellSize, grid, origin, sun };
}

/** Distance squared in local meters. */
function dist2(a: XY, b: XY): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/**
 * Shade test for a single sample point (local meters) using the grid index.
 * Checks building footprints/shadows AND tree canopy disks/shadows.
 */
function isShadedIndexed(p: XY, index: ShadeIndex): boolean {
  const k = Math.floor(p.x / index.cellSize) + "," + Math.floor(p.y / index.cellSize);
  const cands = index.grid.get(k);
  if (!cands) return false;
  for (const entry of cands) {
    if (entry.t === "b") {
      const sb = index.buildings[entry.i];
      const fbb = sb.footprintBBox;
      if (
        p.x >= fbb.minX &&
        p.x <= fbb.maxX &&
        p.y >= fbb.minY &&
        p.y <= fbb.maxY &&
        pointInPolygon(p, sb.footprintRing)
      ) {
        return true;
      }
      if (sb.shadow) {
        const sbb = sb.shadow.bbox;
        if (
          p.x >= sbb.minX &&
          p.x <= sbb.maxX &&
          p.y >= sbb.minY &&
          p.y <= sbb.maxY &&
          pointInPolygon(p, sb.shadow.ring)
        ) {
          return true;
        }
      }
    } else {
      // Tree canopy: shaded if within radius of canopy center OR shadow center
      const tr = index.trees[entry.i];
      const r2 = tr.radius * tr.radius;
      if (dist2(p, tr.center) <= r2) return true;
      if (tr.hasShadow && dist2(p, tr.shadowCenter) <= r2) return true;
    }
  }
  return false;
}

/**
 * Compute shade fraction for a polyline (list of lat/lng points) using the
 * spatial index. Samples `samplesPerSeg` interior points per segment.
 *
 * When the sun is below the meaningful threshold, returns 1 (full shade) for
 * every segment.
 */
export function shadeFractionForPolyline(
  polyline: LatLng[],
  index: ShadeIndex,
  samplesPerSeg = 5,
): number {
  if (polyline.length < 2) return 0;
  const { sun, origin } = index;
  if (!sun.isDaytime || sun.altitude < MIN_SUN_ALTITUDE) return 1;

  let shaded = 0;
  let total = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    const a = toMeters(origin, polyline[i]);
    const b = toMeters(origin, polyline[i + 1]);
    const steps = Math.max(1, samplesPerSeg);
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (isShadedIndexed(p, index)) shaded++;
      total++;
    }
  }
  return total === 0 ? 0 : shaded / total;
}
