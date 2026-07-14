/**
 * POST /api/shade-route
 *
 * Proxies to the routing mini-service (port 3003) for process isolation.
 * The heavy routing/OSM/shade computation runs in a separate bun process so
 * that if it OOMs, the Next.js web server survives.
 *
 * Falls back to in-process computation if the routing service is unavailable.
 *
 * Body: {
 *   origin:      { lat, lng },
 *   destination: { lat, lng },
 *   date:        ISO string (the moment to evaluate sun position),
 *   alpha:       number 0..0.85  (shade preference; 0 = shortest path)
 * }
 */

import { NextResponse } from "next/server";
import type { LatLng } from "@/lib/shadewalk/geo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ROUTING_SERVICE_PORT = 3003;
const ROUTING_SERVICE_TIMEOUT = 45000;

interface PlanBody {
  origin: LatLng;
  destination: LatLng;
  date?: string;
  alpha?: number;
}

function isLatLng(v: unknown): v is LatLng {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as LatLng).lat === "number" &&
    typeof (v as LatLng).lng === "number" &&
    Number.isFinite((v as LatLng).lat) &&
    Number.isFinite((v as LatLng).lng) &&
    Math.abs((v as LatLng).lat) <= 90 &&
    Math.abs((v as LatLng).lng) <= 180
  );
}

export async function POST(req: Request) {
  let body: PlanBody;
  try {
    body = (await req.json()) as PlanBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!isLatLng(body.origin) || !isLatLng(body.destination)) {
    return NextResponse.json(
      { error: "origin and destination must be { lat, lng } numbers." },
      { status: 400 },
    );
  }

  const date = body.date ? new Date(body.date) : new Date();
  if (Number.isNaN(date.getTime())) {
    return NextResponse.json({ error: "Invalid date." }, { status: 400 });
  }

  let alpha = typeof body.alpha === "number" ? body.alpha : 0.6;
  alpha = Math.max(0, Math.min(0.85, alpha));

  const payload = JSON.stringify({
    origin: body.origin,
    destination: body.destination,
    date: date.toISOString(),
    alpha,
  });

  // Try the routing mini-service first (process isolation)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROUTING_SERVICE_TIMEOUT);
    const res = await fetch(`http://localhost:${ROUTING_SERVICE_PORT}/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      return NextResponse.json(data);
    }
    // Non-OK: fall through to in-process fallback
    console.warn(`[shade-route] routing service returned ${res.status}, falling back to in-process`);
  } catch (err) {
    console.warn(`[shade-route] routing service unavailable: ${err instanceof Error ? err.message : err}, falling back to in-process`);
  }

  // Fallback: run in-process (no isolation, but ensures the app still works
  // if the mini-service is down)
  try {
    const { planTrip } = await import("@/lib/shadewalk/plan");
    const result = await planTrip({
      origin: body.origin,
      destination: body.destination,
      date,
      alpha,
    });
    return NextResponse.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: "Failed to plan route.", detail: msg },
      { status: 500 },
    );
  }
}
