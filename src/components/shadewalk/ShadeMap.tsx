"use client";

import "leaflet/dist/leaflet.css";
import {
  MapContainer,
  TileLayer,
  Polygon,
  Polyline,
  CircleMarker,
  Marker,
  useMap,
  useMapEvents,
} from "react-leaflet";
import L from "leaflet";
import { useEffect, useMemo } from "react";
import type { PlanResult, LatLng, TreeForViz } from "./types";

type RGB = [number, number, number];

function lerpColor(a: RGB, b: RGB, t: number): string {
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return `rgb(${r},${g},${bl})`;
}

const SUN: RGB = [245, 158, 11]; // amber
const SHADE: RGB = [16, 185, 129]; // emerald

/** 0 = full sun (amber), 1 = full shade (emerald). */
function shadeColor(shade: number): string {
  return lerpColor(SUN, SHADE, Math.max(0, Math.min(1, shade)));
}

/** Building fill ramp by height (meters) — light sand → deep terracotta. */
function buildingColor(height: number): { fill: string; opacity: number } {
  const h = Math.max(3, height);
  const t = Math.max(0, Math.min(1, (h - 3) / 90));
  const low: RGB = [252, 217, 168];
  const high: RGB = [154, 74, 31];
  return { fill: lerpColor(low, high, t), opacity: 0.45 + t * 0.3 };
}

function makePinIcon(color: string, label: string): L.DivIcon {
  return L.divIcon({
    className: "shadewalk-pin",
    html: `<div style="
      width:30px;height:30px;border-radius:50% 50% 50% 0;
      background:${color};transform:rotate(-45deg);
      border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.4);
      display:flex;align-items:center;justify-content:center;">
      <span style="transform:rotate(45deg);color:#fff;font-weight:700;font-size:13px;font-family:system-ui;">${label}</span>
    </div>`,
    iconSize: [30, 30],
    iconAnchor: [4, 28],
  });
}

interface FitBoundsProps {
  plan: PlanResult | null;
  origin: LatLng | null;
  destination: LatLng | null;
  trigger: number;
}

function FitBounds({ plan, origin, destination, trigger }: FitBoundsProps) {
  const map = useMap();
  useEffect(() => {
    const pts: LatLng[] = [];
    if (plan?.shadeRoute?.geometry) pts.push(...plan.shadeRoute.geometry);
    if (plan?.shortestRoute?.geometry) pts.push(...plan.shortestRoute.geometry);
    if (origin) pts.push(origin);
    if (destination) pts.push(destination);
    if (pts.length === 0) return;
    const bounds = L.latLngBounds(pts.map((p) => [p.lat, p.lng] as [number, number]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17 });
  }, [trigger]);
  return null;
}

interface ClickHandlerProps {
  enabled: boolean;
  onPick: (p: LatLng) => void;
}

function ClickHandler({ enabled, onPick }: ClickHandlerProps) {
  useMapEvents({
    click(e) {
      if (!enabled) return;
      onPick({ lat: e.latlng.lat, lng: e.latlng.lng });
    },
  });
  return null;
}

export interface ShadeMapLayers {
  buildings: boolean;
  heatmap: boolean;
  shortest: boolean;
}

interface ShadeMapProps {
  plan: PlanResult | null;
  origin: LatLng | null;
  destination: LatLng | null;
  center: LatLng;
  pickMode: "origin" | "destination" | null;
  layers: ShadeMapLayers;
  fitTrigger: number;
  onMapPick: (p: LatLng, mode: "origin" | "destination") => void;
}

export function ShadeMap({
  plan,
  origin,
  destination,
  center,
  pickMode,
  layers,
  fitTrigger,
  onMapPick,
}: ShadeMapProps) {
  const originIcon = useMemo(() => makePinIcon("#10b981", "A"), []);
  const destIcon = useMemo(() => makePinIcon("#e11d48", "B"), []);

  // Buildings are already filtered server-side to those near the route.
  const buildings = useMemo(() => {
    if (!plan || !layers.buildings) return [];
    return plan.buildings;
  }, [plan, layers.buildings]);

  // Trees are already filtered server-side to those near the route.
  const trees: TreeForViz[] = useMemo(() => {
    if (!plan || !layers.buildings) return [];
    return plan.trees ?? [];
  }, [plan, layers.buildings]);

  return (
    <MapContainer
      center={[center.lat, center.lng]}
      zoom={15}
      scrollWheelZoom
      preferCanvas
      className="h-full w-full"
      style={{ background: "#eef2ef" }}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
        url="https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png"
        subdomains="abcd"
        maxZoom={20}
      />
      <ClickHandler
        enabled={pickMode !== null}
        onPick={(p) => pickMode && onMapPick(p, pickMode)}
      />
      <FitBounds
        plan={plan}
        origin={origin}
        destination={destination}
        trigger={fitTrigger}
      />

      {/* Buildings (massing model) — only near the shade route */}
      {buildings.map((b) => {
        const { fill, opacity } = buildingColor(b.height);
        return (
          <Polygon
            key={`b-${b.id}`}
            positions={b.ring.map((p) => [p.lat, p.lng]) as [number, number][]}
            pathOptions={{
              color: "rgba(122,63,26,0.65)",
              weight: 0.6,
              fillColor: fill,
              fillOpacity: opacity,
            }}
          />
        );
      })}

      {/* Trees along the route — small green canopy circles */}
      {trees.map((t, i) => (
        <CircleMarker
          key={`t-${i}`}
          center={[t.lat, t.lng]}
          radius={Math.max(4, t.radius * 1.2)}
          pathOptions={{
            color: "#15803d",
            weight: 1,
            fillColor: "#22c55e",
            fillOpacity: 0.55,
          }}
        />
      ))}

      {/* Shortest (comparison) route — dashed slate */}
      {layers.shortest && plan?.shortestRoute?.geometry && (
        <Polyline
          positions={
            plan.shortestRoute.geometry.map((p) => [p.lat, p.lng]) as [number, number][]
          }
          pathOptions={{
            color: "#64748b",
            weight: 4,
            opacity: 0.7,
            dashArray: "2 8",
            lineCap: "round",
          }}
        />
      )}

      {/* Shade route — colored step-by-step by shade fraction.
          Each step is rendered as a separate Polyline so the color shows
          which parts of the route are sunny (amber) vs shady (emerald). */}
      {plan?.shadeRoute?.steps && layers.heatmap && (
        <>
          {/* Dark outline underlay for contrast */}
          {plan.shadeRoute.steps.map((s, i) =>
            s.geometry.length >= 2 ? (
              <Polyline
                key={`ro-${i}`}
                positions={s.geometry.map((p) => [p.lat, p.lng]) as [number, number][]}
                pathOptions={{
                  color: "#1f2937",
                  weight: plan.shadeRoute.isFallback ? 7 : 8.5,
                  opacity: 0.25,
                  lineCap: "round",
                  lineJoin: "round",
                  dashArray: plan.shadeRoute.isFallback ? "8 10" : undefined,
                }}
              />
            ) : null,
          )}
          {/* Shade-colored step segments */}
          {plan.shadeRoute.steps.map((s, i) =>
            s.geometry.length >= 2 ? (
              <Polyline
                key={`rs-${i}`}
                positions={s.geometry.map((p) => [p.lat, p.lng]) as [number, number][]}
                pathOptions={{
                  color: shadeColor(s.shade),
                  weight: plan.shadeRoute.isFallback ? 5 : 6.5,
                  opacity: 0.95,
                  lineCap: "round",
                  lineJoin: "round",
                  dashArray: plan.shadeRoute.isFallback ? "8 10" : undefined,
                }}
              />
            ) : null,
          )}
        </>
      )}

      {/* When heatmap layer is off, show the route as a plain emerald line */}
      {plan?.shadeRoute?.geometry && !layers.heatmap && (
        <Polyline
          positions={
            plan.shadeRoute.geometry.map((p) => [p.lat, p.lng]) as [number, number][]
          }
          pathOptions={
            plan.shadeRoute.isFallback
              ? {
                  color: "#d97706",
                  weight: 5,
                  opacity: 0.9,
                  dashArray: "8 10",
                  lineCap: "round",
                  lineJoin: "round",
                }
              : {
                  color: "#059669",
                  weight: 6.5,
                  opacity: 0.95,
                  lineCap: "round",
                  lineJoin: "round",
                }
          }
        />
      )}

      {origin && (
        <Marker position={[origin.lat, origin.lng]} icon={originIcon} />
      )}
      {destination && (
        <Marker position={[destination.lat, destination.lng]} icon={destIcon} />
      )}
    </MapContainer>
  );
}
