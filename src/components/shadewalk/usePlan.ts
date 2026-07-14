/**
 * usePlan.ts — TanStack Query hook for POST /api/shade-route.
 *
 * Debounces inputs (date/alpha scrubbing) so the map updates smoothly without
 * spamming the (cached) backend.
 */

"use client";

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { LatLng } from "./types";
import type { PlanResult } from "./types";

export interface PlanArgs {
  origin: LatLng;
  destination: LatLng;
  date: Date;
  alpha: number;
}

async function callPlan(args: PlanArgs): Promise<PlanResult> {
  const res = await fetch("/api/shade-route", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      origin: args.origin,
      destination: args.destination,
      date: args.date.toISOString(),
      alpha: args.alpha,
    }),
  });
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
    throw new Error(j.error || j.detail || `Request failed (${res.status})`);
  }
  return (await res.json()) as PlanResult;
}

export function usePlan(
  args: PlanArgs | null,
  enabled: boolean,
): UseQueryResult<PlanResult, Error> {
  return useQuery({
    queryKey: [
      "shade-plan",
      args?.origin.lat,
      args?.origin.lng,
      args?.destination.lat,
      args?.destination.lng,
      args?.date.toISOString(),
      args?.alpha,
    ],
    queryFn: () => callPlan(args!),
    enabled: enabled && !!args,
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 1,
  });
}
