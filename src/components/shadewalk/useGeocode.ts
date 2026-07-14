/**
 * useGeocode.ts — Forward/reverse geocoding against /api/geocode (Nominatim).
 */

"use client";

import { useQuery } from "@tanstack/react-query";
import type { GeocodeResult, LatLng } from "./types";

async function geocode(q: string): Promise<GeocodeResult[]> {
  const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
  const j = (await res.json()) as { results?: GeocodeResult[]; error?: string };
  return j.results ?? [];
}

async function reverse(p: LatLng): Promise<GeocodeResult | null> {
  const res = await fetch(`/api/geocode?lat=${p.lat}&lng=${p.lng}`);
  const j = (await res.json()) as { results?: GeocodeResult[] };
  return j.results?.[0] ?? null;
}

export function useGeocodeSearch(query: string, enabled: boolean) {
  return useQuery({
    queryKey: ["geocode", query],
    queryFn: () => geocode(query),
    enabled: enabled && query.trim().length >= 3,
    staleTime: 60 * 1000,
    gcTime: 5 * 60 * 1000,
    retry: 0,
  });
}

export function reverseGeocode(p: LatLng): Promise<GeocodeResult | null> {
  return reverse(p);
}
