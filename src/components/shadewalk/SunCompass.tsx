"use client";

import { Sun, Moon } from "lucide-react";
import type { SunPosition } from "./types";

interface SunCompassProps {
  sun: SunPosition;
  date: Date;
}

/** Small compass dial visualising sun azimuth + altitude. */
export function SunCompass({ sun, date }: SunCompassProps) {
  // azimuth is compass bearing TO the sun. Place a dot on the circle.
  const az = sun.azimuth;
  const rad = (az - 90) * (Math.PI / 180); // 0deg=North → top
  const r = 34; // px radius
  const cx = 44;
  const cy = 44;
  const sx = cx + r * Math.cos(rad);
  const sy = cy + r * Math.sin(rad);
  const day = sun.isDaytime;

  // shadow ray (opposite the sun)
  const shadowRad = (sun.shadowBearing - 90) * (Math.PI / 180);
  const shx = cx + r * Math.cos(shadowRad);
  const shy = cy + r * Math.sin(shadowRad);

  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <div className="flex items-center gap-3 rounded-xl border bg-card/95 p-3 shadow-lg backdrop-blur">
      <div className="relative h-[88px] w-[88px] shrink-0">
        <svg viewBox="0 0 88 88" className="h-full w-full">
          {/* compass ring */}
          <circle cx={cx} cy={cy} r={r + 4} fill="none" stroke="rgba(0,0,0,0.08)" strokeWidth={1} />
          <circle cx={cx} cy={cy} r={r} fill="rgba(245,158,11,0.06)" stroke="rgba(0,0,0,0.12)" strokeWidth={1} />
          {/* cardinal marks */}
          {[
            { a: 0, l: "N" },
            { a: 90, l: "E" },
            { a: 180, l: "S" },
            { a: 270, l: "W" },
          ].map((c) => {
            const rr = (c.a - 90) * (Math.PI / 180);
            const x = cx + (r + 4) * Math.cos(rr);
            const y = cy + (r + 4) * Math.sin(rr) + 3;
            return (
              <text
                key={c.l}
                x={x}
                y={y}
                fontSize={8}
                fontWeight={700}
                fill="rgba(0,0,0,0.45)"
                textAnchor="middle"
              >
                {c.l}
              </text>
            );
          })}
          {/* shadow ray */}
          <line x1={cx} y1={cy} x2={shx} y2={shy} stroke="#10b981" strokeWidth={2} strokeDasharray="3 3" opacity={0.7} />
          {/* sun ray */}
          <line x1={cx} y1={cy} x2={sx} y2={sy} stroke="#f59e0b" strokeWidth={2} opacity={0.6} />
          {/* center */}
          <circle cx={cx} cy={cy} r={2} fill="rgba(0,0,0,0.4)" />
          {/* sun disc, scaled by altitude */}
          {day ? (
            <circle
              cx={sx}
              cy={sy}
              r={Math.max(3, 4 + (sun.altitude / 90) * 4)}
              fill="#f59e0b"
              stroke="#fff"
              strokeWidth={1.5}
            />
          ) : (
            <circle cx={sx} cy={sy} r={4} fill="#64748b" stroke="#fff" strokeWidth={1.5} />
          )}
        </svg>
      </div>
      <div className="min-w-[112px]">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          {day ? <Sun className="h-3.5 w-3.5 text-amber-500" /> : <Moon className="h-3.5 w-3.5 text-slate-500" />}
          {day ? "Daytime" : "Below horizon"}
        </div>
        <div className="mt-0.5 text-lg font-bold leading-tight">{timeStr}</div>
        <div className="mt-0.5 space-y-0.5 text-[11px] text-muted-foreground">
          <div>Altitude <span className="font-mono font-semibold text-foreground">{sun.altitude.toFixed(0)}°</span></div>
          <div>Azimuth <span className="font-mono font-semibold text-foreground">{sun.azimuth.toFixed(0)}°</span></div>
        </div>
      </div>
    </div>
  );
}
