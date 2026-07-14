/**
 * GET /api/geocode?q=<query>
 *   Forward geocode a place/address query via OpenStreetMap Nominatim.
 * GET /api/geocode?lat=..&lng=..
 *   Reverse geocode to an address label.
 *
 * Returns { results: [{ lat, lng, label, type }] }
 */

import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 20;

interface NominatimResult {
  lat: string;
  lon: string;
  display_name: string;
  type?: string;
  class?: string;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim();
  const lat = url.searchParams.get("lat");
  const lng = url.searchParams.get("lng");

  const headers = {
    "User-Agent": "ShadeWalk/1.0 (sun-aware walking directions demo)",
    "Accept-Language": "en",
  };

  try {
    if (lat && lng) {
      const r = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18`,
        { headers },
      );
      if (!r.ok) {
        return NextResponse.json({ results: [] }, { status: 200 });
      }
      const j = (await r.json()) as NominatimResult & { address?: Record<string, string> };
      const label =
        j.display_name ||
        [j.address?.road, j.address?.city, j.address?.country].filter(Boolean).join(", ") ||
        `${lat}, ${lng}`;
      return NextResponse.json({
        results: [
          {
            lat: parseFloat(j.lat),
            lng: parseFloat(j.lon),
            label,
            type: j.type ?? "place",
          },
        ],
      });
    }

    if (!q) {
      return NextResponse.json({ error: "Provide ?q= or ?lat=&lng=" }, { status: 400 });
    }

    const r = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=6&addressdetails=1`,
      { headers },
    );
    if (!r.ok) {
      return NextResponse.json({ results: [] }, { status: 200 });
    }
    const arr = (await r.json()) as NominatimResult[];
    const results = arr.map((x) => ({
      lat: parseFloat(x.lat),
      lng: parseFloat(x.lon),
      label: x.display_name,
      type: x.type ?? x.class ?? "place",
    }));
    return NextResponse.json({ results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg, results: [] }, { status: 200 });
  }
}
