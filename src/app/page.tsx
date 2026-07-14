"use client";

import { useEffect, useMemo, useState, useCallback } from "react";
import dynamic from "next/dynamic";
import { TreePine, Sun, MapPinned, Github, Info } from "lucide-react";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import { ControlPanel } from "@/components/shadewalk/ControlPanel";
import { DirectionsPanel } from "@/components/shadewalk/DirectionsPanel";
import { SunCompass } from "@/components/shadewalk/SunCompass";
import { QueryProvider } from "@/components/shadewalk/QueryProvider";
import { usePlan } from "@/components/shadewalk/usePlan";
import { reverseGeocode } from "@/components/shadewalk/useGeocode";
import type { ShadeMapLayers } from "@/components/shadewalk/ShadeMap";
import type { GeocodeResult, LatLng, Preset } from "@/components/shadewalk/types";
import { PRESETS } from "@/components/shadewalk/types";

const ShadeMap = dynamic(
  () =>
    import("@/components/shadewalk/ShadeMap").then((m) => m.ShadeMap),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full w-full items-center justify-center bg-[#eef2ef] text-sm text-muted-foreground">
        Loading map…
      </div>
    ),
  },
);

function useDebounced<T>(value: T, delay: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
}

export default function Home() {
  return (
    <QueryProvider>
      <ShadeWalkApp />
    </QueryProvider>
  );
}

function ShadeWalkApp() {
  // --- Endpoints ---
  const [origin, setOrigin] = useState<LatLng | null>(PRESETS[0].origin);
  const [destination, setDestination] = useState<LatLng | null>(
    PRESETS[0].destination,
  );
  const [originLabel, setOriginLabel] = useState("Grand Central Terminal");
  const [destLabel, setDestLabel] = useState("Bryant Park");

  const [pickMode, setPickMode] = useState<"origin" | "destination" | null>(
    null,
  );

  // --- Time & preference ---
  // The time-of-day is a WALL CLOCK at the route location (not the browser's
  // timezone). It is converted to a real UTC instant using the route longitude
  // so that "9 AM" means 9 AM where you're actually walking.
  const [wallDay, setWallDay] = useState<Date>(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  });
  const [wallMinutes, setWallMinutes] = useState<number>(14 * 60); // 2 PM local
  const [alpha, setAlpha] = useState(0.65);

  const [layers, setLayers] = useState<ShadeMapLayers>({
    buildings: true,
    heatmap: true,
    shortest: true,
  });

  const [fitTrigger, setFitTrigger] = useState(0);
  const bumpFit = useCallback(() => setFitTrigger((t) => t + 1), []);

  // Route-local UTC offset (standard-time approximation from longitude; ignores
  // DST, so up to ±1 h off — acceptable for shade modeling).
  const midLng =
    origin && destination
      ? (origin.lng + destination.lng) / 2
      : (origin?.lng ?? PRESETS[0].origin.lng);
  const offsetHours = Math.round(midLng / 15);

  // Convert wall-clock (route-local) → real UTC instant.
  const date = useMemo(() => {
    const y = wallDay.getFullYear();
    const mo = wallDay.getMonth();
    const d = wallDay.getDate();
    const h = Math.floor(wallMinutes / 60);
    const mi = wallMinutes % 60;
    return new Date(Date.UTC(y, mo, d, h, mi) - offsetHours * 3600 * 1000);
  }, [wallDay, wallMinutes, offsetHours]);

  const onNow = useCallback(() => {
    const now = new Date();
    const routeWall = new Date(now.getTime() + offsetHours * 3600 * 1000);
    setWallDay(
      new Date(
        routeWall.getUTCFullYear(),
        routeWall.getUTCMonth(),
        routeWall.getUTCDate(),
      ),
    );
    setWallMinutes(routeWall.getUTCHours() * 60 + routeWall.getUTCMinutes());
  }, [offsetHours]);

  // --- Debounced values for the query (smooth time/alpha scrubbing) ---
  const debouncedDate = useDebounced(date, 450);
  const debouncedAlpha = useDebounced(alpha, 350);

  const args = useMemo(() => {
    if (!origin || !destination) return null;
    return {
      origin,
      destination,
      date: debouncedDate,
      alpha: debouncedAlpha,
    };
  }, [origin, destination, debouncedDate, debouncedAlpha]);

  const planQuery = usePlan(args, !!origin && !!destination);
  const plan = planQuery.data ?? null;

  // Surface backend errors as toasts.
  useEffect(() => {
    if (planQuery.error) {
      toast.error(planQuery.error.message);
    }
  }, [planQuery.error]);

  // Reverse-geocode default labels on first mount (best-effort).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const a = await reverseGeocode(PRESETS[0].origin).catch(() => null);
      const b = await reverseGeocode(PRESETS[0].destination).catch(() => null);
      if (cancelled) return;
      if (a) setOriginLabel(a.label);
      if (b) setDestLabel(b.label);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // --- Handlers ---
  const handleOriginSelect = useCallback(
    (r: GeocodeResult) => {
      setOrigin({ lat: r.lat, lng: r.lng });
      setOriginLabel(r.label);
      setPickMode(null);
      bumpFit();
    },
    [bumpFit],
  );
  const handleDestSelect = useCallback(
    (r: GeocodeResult) => {
      setDestination({ lat: r.lat, lng: r.lng });
      setDestLabel(r.label);
      setPickMode(null);
      bumpFit();
    },
    [bumpFit],
  );
  const handleOriginClear = useCallback(() => setOrigin(null), []);
  const handleDestClear = useCallback(() => setDestination(null), []);

  const handleSwap = useCallback(() => {
    setOrigin(destination);
    setDestination(origin);
    setOriginLabel(destLabel);
    setDestLabel(originLabel);
    bumpFit();
  }, [origin, destination, originLabel, destLabel, bumpFit]);

  const handleMapPick = useCallback(
    async (p: LatLng, mode: "origin" | "destination") => {
      setPickMode(null);
      const label = `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;
      if (mode === "origin") {
        setOrigin(p);
        setOriginLabel(label);
      } else {
        setDestination(p);
        setDestLabel(label);
      }
      bumpFit();
      const r = await reverseGeocode(p).catch(() => null);
      if (r) {
        if (mode === "origin") setOriginLabel(r.label);
        else setDestLabel(r.label);
      }
    },
    [bumpFit],
  );

  const handlePreset = useCallback(
    (p: Preset) => {
      setOrigin(p.origin);
      setDestination(p.destination);
      setOriginLabel(p.name + " · start");
      setDestLabel(p.name + " · end");
      setPickMode(null);
      bumpFit();
      // best-effort reverse geocode for nicer labels
      (async () => {
        const a = await reverseGeocode(p.origin).catch(() => null);
        const b = await reverseGeocode(p.destination).catch(() => null);
        if (a) setOriginLabel(a.label);
        if (b) setDestLabel(b.label);
      })();
    },
    [bumpFit],
  );

  const mapCenter = origin ?? PRESETS[0].origin;
  const warnings = plan?.warnings ?? [];

  return (
    <div className="flex min-h-screen flex-col bg-[#f7f6f3] text-foreground lg:h-screen lg:overflow-hidden dark:bg-[#14110d]">
      {/* Header */}
      <header className="z-30 flex shrink-0 items-center justify-between border-b bg-background/95 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-amber-500 to-emerald-600 text-white shadow-sm">
            <TreePine className="h-5 w-5" />
          </div>
          <div className="leading-tight">
            <h1 className="text-base font-bold tracking-tight">ShadeWalk</h1>
            <p className="hidden text-[11px] text-muted-foreground sm:block">
              Sun-aware walking directions from OpenStreetMap 3D data
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden items-center gap-1 rounded-full border bg-muted/50 px-2.5 py-1 text-[11px] text-muted-foreground md:flex">
            <Sun className="h-3 w-3 text-amber-500" />
            Models real building heights &amp; live sun position
          </span>
          <a
            href="https://www.openstreetmap.org/copyright"
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted"
          >
            <Github className="h-3 w-3" />
            OSM data
          </a>
        </div>
      </header>

      {/* Main */}
      <main className="flex flex-1 flex-col lg:flex-row lg:min-h-0 lg:overflow-hidden">
        {/* Controls */}
        <aside className="w-full shrink-0 overflow-y-auto border-b bg-background p-4 lg:w-[340px] lg:border-b-0 lg:border-r lg:min-h-0 lg:max-h-none">
          <ControlPanel
            origin={origin}
            destination={destination}
            originLabel={originLabel}
            destLabel={destLabel}
            onOriginLabel={setOriginLabel}
            onDestLabel={setDestLabel}
            onOriginSelect={handleOriginSelect}
            onDestSelect={handleDestSelect}
            onOriginClear={handleOriginClear}
            onDestClear={handleDestClear}
            onSwap={handleSwap}
            pickMode={pickMode}
            onPickMode={setPickMode}
            wallDay={wallDay}
            wallMinutes={wallMinutes}
            onWallDayChange={setWallDay}
            onWallMinutesChange={setWallMinutes}
            onNow={onNow}
            alpha={alpha}
            onAlphaChange={setAlpha}
            layers={layers}
            onLayersChange={setLayers}
            onPreset={handlePreset}
            warnings={warnings}
            isLoading={planQuery.isFetching}
          />
        </aside>

        {/* Map */}
        <div
          className={`relative h-[45vh] w-full shrink-0 lg:h-full lg:flex-1 lg:min-h-0 ${
            pickMode ? "cursor-crosshair" : ""
          }`}
        >
          <ShadeMap
            plan={plan}
            origin={origin}
            destination={destination}
            center={mapCenter}
            pickMode={pickMode}
            layers={layers}
            fitTrigger={fitTrigger}
            onMapPick={handleMapPick}
          />

          {/* Sun compass overlay */}
          {plan && (
            <div className="pointer-events-none absolute right-3 top-3 z-[500]">
              <SunCompass sun={plan.sun} date={debouncedDate} />
            </div>
          )}

          {/* Pick-mode banner */}
          {pickMode && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-[500] -translate-x-1/2">
              <div
                className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-white shadow-lg ${
                  pickMode === "origin" ? "bg-emerald-600" : "bg-rose-600"
                }`}
              >
                <MapPinned className="h-4 w-4" />
                Click the map to set the {pickMode === "origin" ? "start" : "end"} point
              </div>
            </div>
          )}

          {/* Legend */}
          <div className="pointer-events-none absolute bottom-3 left-3 z-[500] rounded-lg border bg-background/90 px-3 py-2 text-[11px] shadow-sm backdrop-blur">
            <div className="mb-1 font-semibold text-muted-foreground">
              Route shade
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10px]">Sunny</span>
              <div
                className="h-2 w-24 rounded-full"
                style={{
                  background:
                    "linear-gradient(90deg, rgb(245,158,11), rgb(16,185,129))",
                }}
              />
              <span className="text-[10px]">Shady</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]">
              <span className="flex items-center gap-1">
                <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500/60 border border-emerald-700" />
                Tree
              </span>
              <span className="flex items-center gap-1">
                <span
                  className="inline-block h-0.5 w-3 border-t-2 border-dashed border-slate-500"
                  style={{ borderTopStyle: "dashed" }}
                />
                Shortest
              </span>
              <span className="flex items-center gap-1">
                <span
                  className="inline-block h-0.5 w-3 border-t-2 border-dashed border-amber-600"
                  style={{ borderTopStyle: "dashed" }}
                />
                Direct
              </span>
            </div>
          </div>

          {/* Loading veil */}
          {planQuery.isFetching && plan && (
            <div className="pointer-events-none absolute right-3 bottom-3 z-[500] flex items-center gap-2 rounded-full bg-background/90 px-3 py-1.5 text-[11px] shadow-sm backdrop-blur">
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-emerald-500/30 border-t-emerald-500" />
              Updating shade…
            </div>
          )}
        </div>

        {/* Directions */}
        <aside className="w-full shrink-0 border-t bg-background lg:w-[340px] lg:flex lg:min-h-0 lg:flex-col lg:border-t-0 lg:border-l">
          <DirectionsPanel plan={plan} isLoading={planQuery.isFetching} />
        </aside>
      </main>

      {/* Footer */}
      <footer className="mt-auto shrink-0 border-t bg-background px-4 py-2.5 text-[11px] text-muted-foreground">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <Info className="h-3 w-3" />
            Shade is computed from OpenStreetMap building footprints &amp;
            heights and the sun&apos;s azimuth/altitude at your chosen time.
          </span>
          <span>
            Routing &amp; shadow modeling © ShadeWalk · Map data{" "}
            <a
              className="underline hover:text-foreground"
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noreferrer"
            >
              © OpenStreetMap
            </a>{" "}
            contributors
          </span>
        </div>
      </footer>
      <Toaster richColors position="top-center" />
    </div>
  );
}
