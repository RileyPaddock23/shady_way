"use client";

import {
  ArrowDownUp,
  MapPinned,
  Building2,
  Thermometer,
  Route as RouteIcon,
  Calendar as CalendarIcon,
  Clock,
  Sun,
  Sparkles,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { PlaceSearch } from "./PlaceSearch";
import type { GeocodeResult, LatLng, Preset } from "./types";
import { PRESETS } from "./types";
import type { ShadeMapLayers } from "./ShadeMap";
import { format } from "date-fns";

interface ControlPanelProps {
  origin: LatLng | null;
  destination: LatLng | null;
  originLabel: string;
  destLabel: string;
  onOriginLabel: (v: string) => void;
  onDestLabel: (v: string) => void;
  onOriginSelect: (r: GeocodeResult) => void;
  onDestSelect: (r: GeocodeResult) => void;
  onOriginClear: () => void;
  onDestClear: () => void;
  onSwap: () => void;
  pickMode: "origin" | "destination" | null;
  onPickMode: (m: "origin" | "destination" | null) => void;

  /**
   * Wall-clock at the ROUTE LOCATION (not the browser's timezone). The page
   * converts this to a real UTC instant using the route longitude before
   * sending to the API, so "9 AM" means 9 AM where you're walking.
   */
  wallDay: Date;
  wallMinutes: number;
  onWallDayChange: (d: Date) => void;
  onWallMinutesChange: (m: number) => void;
  onNow: () => void;

  alpha: number;
  onAlphaChange: (a: number) => void;

  layers: ShadeMapLayers;
  onLayersChange: (l: ShadeMapLayers) => void;

  onPreset: (p: Preset) => void;

  warnings: string[];
  isLoading: boolean;
}

function wallToHHMM(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const TIME_PRESETS: { label: string; minutes: number | "now" }[] = [
  { label: "Now", minutes: "now" },
  { label: "9 AM", minutes: 540 },
  { label: "12 PM", minutes: 720 },
  { label: "3 PM", minutes: 900 },
  { label: "6 PM", minutes: 1080 },
];

export function ControlPanel(props: ControlPanelProps) {
  const {
    origin,
    destination,
    originLabel,
    destLabel,
    onOriginLabel,
    onDestLabel,
    onOriginSelect,
    onDestSelect,
    onOriginClear,
    onDestClear,
    onSwap,
    pickMode,
    onPickMode,
    wallDay,
    wallMinutes,
    onWallDayChange,
    onWallMinutesChange,
    onNow,
    alpha,
    onAlphaChange,
    layers,
    onLayersChange,
    onPreset,
    warnings,
    isLoading,
  } = props;

  const timeMin = Math.round(wallMinutes / 15) * 15;
  const alphaPct = Math.round((alpha / 0.85) * 100);

  return (
    <div className="flex flex-col gap-5">
      {/* Preset locations */}
      <div>
        <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <Sparkles className="h-3.5 w-3.5 text-amber-500" />
          Demo locations
        </div>
        <Select onValueChange={(v) => {
          const p = PRESETS.find((x) => x.name === v);
          if (p) onPreset(p);
        }}>
          <SelectTrigger className="w-full">
            <SelectValue placeholder="Try a preset city route…" />
          </SelectTrigger>
          <SelectContent>
            {PRESETS.map((p) => (
              <SelectItem key={p.name} value={p.name}>
                <div className="flex flex-col">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-xs text-muted-foreground">{p.description}</span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Origin / Destination */}
      <div className="relative space-y-2">
        <PlaceSearch
          value={originLabel}
          placeholder="Start point (address or place)"
          accentClass="text-emerald-600"
          onValueChange={onOriginLabel}
          onSelect={onOriginSelect}
          onClear={onOriginClear}
        />
        <PlaceSearch
          value={destLabel}
          placeholder="End point (address or place)"
          accentClass="text-rose-600"
          onValueChange={onDestLabel}
          onSelect={onDestSelect}
          onClear={onDestClear}
        />
        <button
          type="button"
          onClick={onSwap}
          className="absolute -right-1 top-1/2 z-10 -translate-y-1/2 rounded-full border bg-background p-1.5 shadow-sm hover:bg-muted"
          aria-label="Swap origin and destination"
          title="Swap origin and destination"
        >
          <ArrowDownUp className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Map pick buttons */}
      <div className="grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant={pickMode === "origin" ? "default" : "outline"}
          size="sm"
          className={
            pickMode === "origin"
              ? "bg-emerald-600 hover:bg-emerald-700"
              : ""
          }
          onClick={() =>
            onPickMode(pickMode === "origin" ? null : "origin")
          }
        >
          <MapPinned className="mr-1.5 h-3.5 w-3.5" />
          {pickMode === "origin" ? "Click map…" : "Pick start"}
        </Button>
        <Button
          type="button"
          variant={pickMode === "destination" ? "default" : "outline"}
          size="sm"
          className={
            pickMode === "destination"
              ? "bg-rose-600 hover:bg-rose-700"
              : ""
          }
          onClick={() =>
            onPickMode(pickMode === "destination" ? null : "destination")
          }
        >
          <MapPinned className="mr-1.5 h-3.5 w-3.5" />
          {pickMode === "destination" ? "Click map…" : "Pick end"}
        </Button>
      </div>

      {/* Date + Time */}
      <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <CalendarIcon className="h-3.5 w-3.5" />
          When are you walking?
        </div>
        <div className="flex items-center gap-2">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" className="flex-1 justify-start text-left font-normal">
                <CalendarIcon className="mr-1.5 h-3.5 w-3.5" />
                {format(wallDay, "EEE, MMM d")}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar
                mode="single"
                selected={wallDay}
                onSelect={(d) => d && onWallDayChange(d)}
                initialFocus
              />
            </PopoverContent>
          </Popover>
          <div className="flex items-center gap-1 rounded-md border bg-background px-2.5 py-1.5 text-sm font-semibold tabular-nums">
            <Clock className="h-3.5 w-3.5 text-muted-foreground" />
            {wallToHHMM(timeMin)}
          </div>
        </div>

        {/* Time-of-day slider */}
        <div className="space-y-1.5">
          <Slider
            min={300}
            max={1260}
            step={15}
            value={[timeMin]}
            onValueChange={(v) => onWallMinutesChange(v[0])}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>5:00</span>
            <span>12:00</span>
            <span>21:00</span>
          </div>
        </div>

        {/* Quick time presets */}
        <div className="flex flex-wrap gap-1.5">
          {TIME_PRESETS.map((tp) => (
            <Button
              key={tp.label}
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() =>
                tp.minutes === "now"
                  ? onNow()
                  : onWallMinutesChange(tp.minutes as number)
              }
            >
              {tp.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Shade preference */}
      <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Sun className="h-3.5 w-3.5 text-amber-500" />
            Shade preference
          </div>
          <Badge variant="outline" className="tabular-nums">
            {alphaPct}%
          </Badge>
        </div>
        <Slider
          min={0}
          max={0.85}
          step={0.05}
          value={[alpha]}
          onValueChange={(v) => onAlphaChange(v[0])}
        />
        <div className="flex justify-between text-[10px] text-muted-foreground">
          <span>Shortest path</span>
          <span>Max shade</span>
        </div>
        <p className="text-[11px] leading-snug text-muted-foreground">
          Higher values accept longer detours to keep you in building shade.
          At 0% this is a normal shortest-path walk.
        </p>
      </div>

      {/* Layers */}
      <div className="space-y-2.5 rounded-lg border bg-muted/30 p-3">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Map layers
        </div>
        <LayerToggle
          icon={<Building2 className="h-3.5 w-3.5" />}
          label="Buildings & trees along route"
          checked={layers.buildings}
          onCheckedChange={(v) => onLayersChange({ ...layers, buildings: v })}
        />
        <LayerToggle
          icon={<Thermometer className="h-3.5 w-3.5" />}
          label="Route shade coloring"
          checked={layers.heatmap}
          onCheckedChange={(v) => onLayersChange({ ...layers, heatmap: v })}
        />
        <LayerToggle
          icon={<RouteIcon className="h-3.5 w-3.5" />}
          label="Shortest route (compare)"
          checked={layers.shortest}
          onCheckedChange={(v) => onLayersChange({ ...layers, shortest: v })}
        />
      </div>

      {/* Warnings */}
      {warnings.length > 0 && (
        <div className="space-y-1.5 rounded-lg border border-amber-300/60 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
          {warnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="leading-snug">{w}</span>
            </div>
          ))}
        </div>
      )}

      {isLoading && (
        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground" />
          Computing sun position & shade…
        </div>
      )}
    </div>
  );
}

function LayerToggle({
  icon,
  label,
  checked,
  onCheckedChange,
}: {
  icon: React.ReactNode;
  label: string;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">{icon}</span>
        {label}
      </div>
      <Switch checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
}
