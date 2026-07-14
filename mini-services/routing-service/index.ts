/**
 * ShadeWalk Routing Service — process-isolated heavy routing.
 *
 * This mini-service does the memory/CPU-intensive work:
 *   - OSM fetch (Overpass)
 *   - LiDAR height enrichment (city open data)
 *   - Footprint enrichment (sparse areas)
 *   - Terrain DEM fetch (Open-Meteo)
 *   - Graph build + topology (crossing detection, node merging)
 *   - Shade annotation (buildings + trees + terrain)
 *   - Shade-weighted Dijkstra routing
 *
 * Running in a separate process means:
 *   1. If routing OOMs, the Next.js web server survives (just restart this service).
 *   2. Heavy routing doesn't block web page renders.
 *   3. The service can cache built graphs for fast time-scrubbing.
 *
 * Port: 3003. The Next.js API route proxies via XTransformPort=3003.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { planTrip } from "../../src/lib/shadewalk/plan";

const PORT = 3003;

// Track memory usage for diagnostics
let requestCount = 0;
let lastMemoryMB = 0;

function memoryMB(): number {
  const m = process.memoryUsage();
  return Math.round(m.rss / 1024 / 1024);
}

// Graceful shutdown on OOM-approaching memory pressure
function checkMemoryPressure(): boolean {
  lastMemoryMB = memoryMB();
  // If RSS > 3GB, refuse new requests (let the OS reclaim via GC)
  return lastMemoryMB > 3000;
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Health check
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, port: PORT, requests: requestCount, memoryMB: lastMemoryMB }));
    return;
  }

  if (req.method !== "POST" || req.url !== "/plan") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /plan" }));
    return;
  }

  // Memory pressure guard
  if (checkMemoryPressure()) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Routing service under memory pressure, try again." }));
    return;
  }

  requestCount++;

  // Read body
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024 * 1024) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Request body too large" }));
      return;
    }
  }

  let parsed: {
    origin: { lat: number; lng: number };
    destination: { lat: number; lng: number };
    date?: string;
    alpha?: number;
  };
  try {
    parsed = JSON.parse(body);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid JSON" }));
    return;
  }

  if (
    !parsed.origin ||
    !parsed.destination ||
    typeof parsed.origin.lat !== "number" ||
    typeof parsed.destination.lat !== "number"
  ) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "origin and destination required" }));
    return;
  }

  const date = parsed.date ? new Date(parsed.date) : new Date();
  const alpha = typeof parsed.alpha === "number" ? Math.max(0, Math.min(0.85, parsed.alpha)) : 0.6;

  try {
    const result = await planTrip({
      origin: parsed.origin,
      destination: parsed.destination,
      date,
      alpha,
    });
    lastMemoryMB = memoryMB();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[routing-service] plan failed:", msg);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Planning failed", detail: msg }));
  }
});

server.listen(PORT, () => {
  console.log(`[routing-service] listening on port ${PORT}`);
  console.log(`[routing-service] health: http://localhost:${PORT}/health`);
});

// Log memory every 30s for monitoring
setInterval(() => {
  lastMemoryMB = memoryMB();
  if (requestCount > 0) {
    console.log(`[routing-service] ${requestCount} requests, ${lastMemoryMB}MB RSS`);
  }
}, 30000);
