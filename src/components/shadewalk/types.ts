/**
 * types.ts — Client-side types for ShadeWalk.
 * Mirrors the API response shapes (type-only re-exports from the server lib
 * keep the client bundle clean — these are erased at compile time).
 */

import type { LatLng, BBox } from "@/lib/shadewalk/geo";
import type { SunPosition } from "@/lib/shadewalk/solar";
import type {
  RouteResult,
  RouteStep,
  GraphEdge,
} from "@/lib/shadewalk/routing";

export type { LatLng, BBox, SunPosition, RouteResult, RouteStep, GraphEdge };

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

export interface PlanStats {
  buildingCount: number;
  treeCount: number;
  edgeCount: number;
  wayCount: number;
  bboxAreaKm2: number;
  straightLineM: number;
  routeMarginM: number;
  shadeGainPct: number;
  heightSource: string | null;
  terrainShadow: boolean;
}

export interface PlanResult {
  sun: SunPosition;
  origin: LatLng;
  destination: LatLng;
  bbox: BBox;
  buildings: BuildingForViz[];
  trees: TreeForViz[];
  shadeRoute: RouteResult | null;
  shortestRoute: RouteResult | null;
  edges: EdgeShadeViz[];
  stats: PlanStats;
  warnings: string[];
}

export interface GeocodeResult {
  lat: number;
  lng: number;
  label: string;
  type: string;
}

export interface Preset {
  name: string;
  description: string;
  origin: LatLng;
  destination: LatLng;
}

/** Curated demo locations with dense OSM building height data. */
export const PRESETS: Preset[] = [
  {
    name: "NYC Midtown",
    description: "Grand Central → Bryant Park (dense skyscrapers)",
    origin: { lat: 40.75271, lng: -73.97726 },
    destination: { lat: 40.75359, lng: -73.98323 },
  },
  {
    name: "SF Financial District",
    description: "Transamerica → Embarcadero (tall towers)",
    origin: { lat: 37.79504, lng: -122.40268 },
    destination: { lat: 37.79562, lng: -122.39425 },
  },
  {
    name: "Downtown LA",
    description: "Bunker Hill towers (strong afternoon shade)",
    origin: { lat: 34.05118, lng: -118.25384 },
    destination: { lat: 34.04748, lng: -118.25732 },
  },
  {
    name: "Chicago Loop",
    description: "Canaryville-adjacent canyon of towers",
    origin: { lat: 41.88270, lng: -87.62330 },
    destination: { lat: 41.87959, lng: -87.63556 },
  },
];
