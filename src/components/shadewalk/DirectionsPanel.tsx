"use client";

import { useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  ArrowRight,
  ArrowDownRight,
  ArrowDownLeft,
  ArrowLeft,
  ArrowUpLeft,
  Flag,
  Navigation,
  RotateCcw,
  TreePine,
  Route as RouteIcon,
  AlertTriangle,
  Clock,
  Ruler,
  Building2,
  Layers,
  Sun,
  TrendingUp,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { PlanResult, RouteResult, RouteStep } from "./types";

interface DirectionsPanelProps {
  plan: PlanResult | null;
  isLoading: boolean;
}

const STEP_ICONS: Record<RouteStep["type"], React.ComponentType<{ className?: string }>> = {
  depart: Navigation,
  arrive: Flag,
  straight: ArrowUp,
  slight_left: ArrowUpLeft,
  slight_right: ArrowUpRight,
  left: ArrowLeft,
  right: ArrowRight,
  sharp_left: ArrowDownLeft,
  sharp_right: ArrowDownRight,
  uturn: RotateCcw,
};

function fmtDist(m: number): string {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(2)} km`;
}
function fmtMin(min: number): string {
  if (min < 1) return "<1 min";
  return `${Math.round(min)} min`;
}

function shadeBar(shade: number) {
  const pct = Math.round(shade * 100);
  return (
    <div className="flex items-center gap-1.5">
      <div className="h-1.5 w-12 overflow-hidden rounded-full bg-amber-200">
        <div
          className="h-full rounded-full bg-emerald-500"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="w-7 text-right text-[10px] font-medium tabular-nums text-muted-foreground">
        {pct}%
      </span>
    </div>
  );
}

export function DirectionsPanel({ plan, isLoading }: DirectionsPanelProps) {
  const [active, setActive] = useState<"shade" | "shortest">("shade");

  if (isLoading && !plan) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground lg:min-h-0 lg:flex-1">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-emerald-500" />
        Modeling sun position & building shadows…
      </div>
    );
  }

  if (!plan) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-6 text-center lg:min-h-0 lg:flex-1">
        <div className="rounded-full bg-emerald-50 p-3 dark:bg-emerald-950/40">
          <TreePine className="h-6 w-6 text-emerald-600" />
        </div>
        <div>
          <p className="text-sm font-medium">No route yet</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Set a start and end point to generate shade-aware walking
            directions.
          </p>
        </div>
      </div>
    );
  }

  const shade = plan.shadeRoute;
  const shortest = plan.shortestRoute;
  const isFallback = !!shade?.isFallback;
  if (!shade && !shortest) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        No walkable route could be found between these points in the
        OpenStreetMap pedestrian network.
      </div>
    );
  }

  const shown: RouteResult | null = active === "shade" ? shade : shortest;

  return (
    <div className="flex flex-col lg:min-h-0 lg:flex-1">
      <div className="border-b p-3">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <RouteIcon className="h-3.5 w-3.5" />
          Route comparison
        </div>
        {isFallback ? (
          <div className="rounded-lg border border-amber-300/60 bg-amber-50 p-3 dark:border-amber-700/60 dark:bg-amber-950/30">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              <span className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                Direct route (approximate)
              </span>
            </div>
            {shade && (
              <div className="mt-2 flex items-baseline gap-1">
                <span className="text-lg font-bold tabular-nums">
                  {fmtDist(shade.distance)}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  · {fmtMin(shade.durationMin)} walk
                </span>
              </div>
            )}
            {shade && (
              <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="flex items-center gap-0.5">
                  <TreePine className="h-3 w-3 text-emerald-500" />
                  {Math.round(shade.shadeFraction * 100)}% shade
                </span>
              </div>
            )}
            <p className="mt-2 text-[11px] leading-snug text-amber-800 dark:text-amber-300">
              The street network couldn&apos;t connect these points in
              OpenStreetMap, so this is a straight-line route with shade
              estimated from surrounding buildings.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <RouteCard
              label="Shade route"
              route={shade}
              highlighted
              active={active === "shade"}
              onClick={() => setActive("shade")}
            />
            <RouteCard
              label="Shortest"
              route={shortest}
              active={active === "shortest"}
              onClick={() => setActive("shortest")}
            />
          </div>
        )}

        {/* Delta summary */}
        {!isFallback && shade && shortest && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-muted/60 px-2.5 py-1.5 text-[11px]">
            <span className="flex items-center gap-1">
              <Ruler className="h-3 w-3 text-muted-foreground" />
              {plan.stats.routeMarginM >= 0 ? "+" : ""}
              {fmtDist(Math.abs(plan.stats.routeMarginM))}
              {plan.stats.routeMarginM >= 0 ? " longer" : " shorter"}
            </span>
            <span className="flex items-center gap-1">
              <Clock className="h-3 w-3 text-muted-foreground" />
              {shade.durationMin - shortest.durationMin >= 0 ? "+" : ""}
              {fmtMin(Math.abs(shade.durationMin - shortest.durationMin))}
            </span>
            <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
              <TrendingUp className="h-3 w-3" />
              {plan.stats.shadeGainPct >= 0 ? "+" : ""}
              {Math.abs(plan.stats.shadeGainPct).toFixed(0)} pts shade
            </span>
          </div>
        )}
      </div>

      {/* Steps */}
      <ScrollArea className="lg:min-h-0 lg:flex-1">
        <div className="p-3">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Navigation className="h-3.5 w-3.5" />
            Turn-by-turn · {active === "shade" ? "Shade route" : "Shortest"}
          </div>
          {shown ? (
            <ol className="relative space-y-1">
              {shown.steps.map((s, i) => {
                const Icon = STEP_ICONS[s.type] ?? ArrowUp;
                return (
                  <li
                    key={i}
                    className="relative flex items-start gap-3 rounded-md px-2 py-2 hover:bg-muted/50"
                  >
                    <div
                      className={cn(
                        "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                        s.type === "depart"
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400"
                          : s.type === "arrive"
                            ? "bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-400"
                            : "bg-muted text-foreground",
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-snug">{s.instruction}</p>
                      <div className="mt-1 flex items-center gap-3">
                        {s.distance > 0 && (
                          <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                            <Ruler className="h-3 w-3" />
                            {fmtDist(s.distance)}
                          </span>
                        )}
                        {s.type !== "arrive" && s.type !== "depart" && shadeBar(s.shade)}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground">No steps available.</p>
          )}
        </div>
      </ScrollArea>

      {/* Stats footer */}
      <div className="border-t bg-muted/30 p-3">
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <Stat
            icon={<Building2 className="h-3 w-3" />}
            label="Buildings"
            value={plan.stats.buildingCount.toLocaleString()}
          />
          <Stat
            icon={<TreePine className="h-3 w-3" />}
            label="Trees"
            value={plan.stats.treeCount.toLocaleString()}
          />
          <Stat
            icon={<Layers className="h-3 w-3" />}
            label="Streets"
            value={plan.stats.edgeCount.toLocaleString()}
          />
          <Stat
            icon={<Sun className="h-3 w-3" />}
            label="Sun altitude"
            value={`${plan.sun.altitude.toFixed(0)}°`}
          />
        </div>
        {/* Data source badges */}
        <div className="mt-2 flex flex-wrap gap-1">
          {plan.stats.heightSource && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[9px]">
              LiDAR heights ({plan.stats.heightSource.toUpperCase()})
            </Badge>
          )}
          {plan.stats.terrainShadow && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[9px]">
              Terrain shadow
            </Badge>
          )}
          {plan.stats.treeCount > 0 && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[9px]">
              Tree canopy
            </Badge>
          )}
        </div>
      </div>
    </div>
  );
}

function RouteCard({
  label,
  route,
  highlighted,
  active,
  onClick,
}: {
  label: string;
  route: RouteResult | null;
  highlighted?: boolean;
  active: boolean;
  onClick: () => void;
}) {
  if (!route) {
    return (
      <div className="rounded-lg border border-dashed p-2.5 text-center text-[11px] text-muted-foreground">
        {label}
        <br />
        unavailable
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-lg border p-2.5 text-left transition-colors",
        active
          ? highlighted
            ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30"
            : "border-slate-400 bg-slate-50 dark:bg-slate-900/40"
          : "hover:bg-muted/50",
      )}
    >
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {label}
        </span>
        {highlighted && (
          <Badge className="bg-emerald-600 px-1.5 py-0 text-[9px] hover:bg-emerald-600">
            shadiest
          </Badge>
        )}
      </div>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="text-lg font-bold tabular-nums">
          {fmtDist(route.distance)}
        </span>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-0.5">
          <Clock className="h-3 w-3" />
          {fmtMin(route.durationMin)}
        </span>
        <span className="flex items-center gap-0.5">
          <TreePine className="h-3 w-3 text-emerald-500" />
          {Math.round(route.shadeFraction * 100)}% shade
        </span>
      </div>
    </button>
  );
}

function Stat({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-muted-foreground">{icon}</span>
      <span className="text-muted-foreground">{label}:</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}
