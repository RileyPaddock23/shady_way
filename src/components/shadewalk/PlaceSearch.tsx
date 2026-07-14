"use client";

import { useState, useRef, useEffect } from "react";
import { Search, MapPin, X, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useGeocodeSearch } from "./useGeocode";
import type { GeocodeResult, LatLng } from "./types";

interface PlaceSearchProps {
  value: string;
  placeholder: string;
  accentClass: string; // tailwind color for the icon/marker
  onValueChange: (v: string) => void;
  onSelect: (r: GeocodeResult) => void;
  onClear: () => void;
}

export function PlaceSearch({
  value,
  placeholder,
  accentClass,
  onValueChange,
  onSelect,
  onClear,
}: PlaceSearchProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const { data, isFetching } = useGeocodeSearch(value, open);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const results = data ?? [];

  return (
    <div ref={ref} className="relative">
      <div className="relative">
        <MapPin className={`pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 ${accentClass}`} />
        <Input
          value={value}
          placeholder={placeholder}
          onChange={(e) => {
            onValueChange(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          className="pl-9 pr-9"
        />
        {value ? (
          <button
            type="button"
            onClick={() => {
              onValueChange("");
              onClear();
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Clear"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        )}
        {isFetching && (
          <Loader2 className="absolute right-8 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" />
        )}
      </div>
      {open && results.length > 0 && (
        <div className="absolute z-[1000] mt-1 max-h-72 w-full overflow-y-auto rounded-md border bg-popover shadow-lg">
          {results.map((r, i) => (
            <button
              key={`${r.lat},${r.lng},${i}`}
              type="button"
              onClick={() => {
                onSelect(r);
                onValueChange(r.label);
                setOpen(false);
              }}
              className="flex w-full items-start gap-2 border-b border-border/50 px-3 py-2 text-left text-sm last:border-0 hover:bg-accent"
            >
              <MapPin className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${accentClass}`} />
              <span className="line-clamp-2 text-xs leading-snug">{r.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export type { LatLng };
