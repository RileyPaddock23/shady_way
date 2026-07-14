/**
 * solar.ts — Sun position modeling for ShadeWalk.
 *
 * Wraps suncalc and converts its conventions into a convenient form:
 *   - altitude: degrees above horizon (0 = horizon, 90 = zenith)
 *   - azimuth:  compass bearing TO the sun, degrees from north clockwise
 *                            (0=N, 90=E, 180=S, 270=W)
 *
 * Shadow geometry:
 *   - shadowBearing: compass direction shadows are CAST (opposite of sun)
 *   - shadowVector:  unit vector in local meters (x=east, y=north) pointing
 *                    along the ground in the shadow direction
 *   - shadowLengthForHeight(h): ground length of a shadow cast by an object
 *                    of height h, given the sun altitude. Capped & guarded.
 */

import { getPosition, getTimes } from "suncalc";
import type { LatLng } from "./geo";

export interface SunPosition {
  /** Degrees above horizon. */
  altitude: number;
  /** Compass bearing TO the sun, degrees from north clockwise. */
  azimuth: number;
  /** Compass bearing shadows are cast, degrees from north clockwise. */
  shadowBearing: number;
  /** Unit ground vector (x=east, y=north) along shadow direction. */
  shadowVector: { x: number; y: number };
  /** True when sun is above horizon enough to cast meaningful shadows. */
  isDaytime: boolean;
  /** ISO string of the evaluated moment (UTC). */
  iso: string;
}

const DEG = Math.PI / 180;

/**
 * Compute sun position for a given location and time.
 * @param loc  observer location
 * @param date JS Date (any timezone; SunCalc uses the UTC instant)
 */
export function getSunPosition(loc: LatLng, date: Date): SunPosition {
  const pos = getPosition(date, loc.lat, loc.lng);
  // suncalc 2.x returns degrees:
  //   - altitude: degrees above the horizon (apparent, refraction-corrected)
  //   - azimuth:  compass bearing TO the sun, degrees from north clockwise
  //               (0=N, 90=E, 180=S, 270=W)
  const altitude = pos.altitude;
  const azimuth = ((pos.azimuth % 360) + 360) % 360;
  // Shadows are cast opposite the sun.
  const shadowBearing = (azimuth + 180) % 360;
  const sbr = shadowBearing * DEG;
  const shadowVector = { x: Math.sin(sbr), y: Math.cos(sbr) };
  const isDaytime = altitude > 1; // ignore twilight glow for shade purposes
  return {
    altitude,
    azimuth,
    shadowBearing,
    shadowVector,
    isDaytime,
    iso: date.toISOString(),
  };
}

/**
 * Ground length of the shadow cast by an object of given height (meters),
 * for the supplied sun altitude (degrees).
 *
 * Returns Infinity when the sun is at/below the horizon (object shaded fully
 * downrange) and a large but finite value near the horizon. Callers should
 * cap this to a sensible local maximum.
 */
export function shadowLengthForHeight(height: number, altitudeDeg: number): number {
  if (altitudeDeg <= 0) return Infinity;
  const tanA = Math.tan(altitudeDeg * DEG);
  if (tanA <= 1e-3) return height / tanA; // very long shadow
  return height / tanA;
}

/**
 * Convenient solar "events" for a day at a location (for the time slider UI).
 */
export function getSunTimes(loc: LatLng, date: Date) {
  const times = getTimes(date, loc.lat, loc.lng);
  return {
    sunrise: times.sunrise,
    sunset: times.sunset,
    solarNoon: times.solarNoon,
    goldenHourEnd: times.goldenHourEnd,
    goldenHour: times.goldenHour,
  };
}
