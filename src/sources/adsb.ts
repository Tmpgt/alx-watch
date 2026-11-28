// "Airwatch" - detect low/slow aircraft (typically police or news helicopters)
// over the Alexandria area using the free adsb.lol community feed.
// A helicopter orbiting low over town is often the earliest sign something is up.

import { ADSB_URL, BBOX_WIDE } from "../config";
import { inBBox } from "../geo";
import { upsertEvent, setMeta, type EnvLike, type IncomingEvent } from "../ingest";

interface Aircraft {
  hex?: string;
  flight?: string; // callsign
  r?: string; // registration
  t?: string; // ICAO type designator
  lat?: number;
  lon?: number;
  alt_baro?: number | string; // feet (may be "ground")
  gs?: number; // knots
  track?: number;
  seen?: number;
}

// Type designators that indicate rotorcraft, plus common helicopter prefixes.
const HELI_PREFIX = /^(B\d{2,3}|R\d{2,3}|H\d{2,3}|S\d{2,3}|EC\d{2}|AS\d{2}|A\d{3}|UH\d|CH\d|MH\d|OH\d|V\d{2}|N\d{2}|K\d{3}|KA\d{2}|C\d{2}|G\d)/;

function altFeet(a: Aircraft): number | null {
  const v = a.alt_baro;
  if (typeof v === "number") return v;
  if (v === "ground") return 0;
  return null;
}

export async function runAdsb(env: EnvLike): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let data: { ac?: Aircraft[] };
  try {
    const res = await fetch(ADSB_URL, {
      headers: { "User-Agent": "ALXWatch/1.0" },
    });
    if (!res.ok) return 0;
    data = (await res.json()) as { ac?: Aircraft[] };
  } catch {
    return 0;
  }

  let upserted = 0;
  for (const a of data.ac ?? []) {
    const lat = a.lat;
    const lon = a.lon;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    if (!inBBox(lat, lon, BBOX_WIDE)) continue;

    const alt = altFeet(a);
    if (alt === null) continue;

    const type = (a.t ?? "").trim().toUpperCase();
    const isHeli = HELI_PREFIX.test(type);
    const gs = typeof a.gs === "number" ? a.gs : 999;

    // Only care about rotorcraft, or something unusually low & slow.
    // Altitude above ~2500 ft is almost always ordinary traffic passing through.
    const interesting =
      isHeli && alt < 3000 && gs < 110;

    if (!interesting) continue;

    const callsign = (a.flight ?? "").trim();
    const reg = (a.r ?? "").trim();
    const label = [callsign, reg, type].filter(Boolean).join(" / ");

    const ev: IncomingEvent = {
      source: "adsb",
      sourceLabel: "Airwatch (ADS-B)",
      externalId: a.hex ?? `${callsign}${reg}`,
      title: `Helicopter activity - ${label || "unknown"}`,
      summary: `Low-altitude helicopter over the area (${Math.round(alt)} ft, ${Math.round(gs)} kt).`,
      lat,
      lon,
      occurredAt: now,
      active: true,
      category: "air",
      severity: "low",
      extra: { hex: a.hex ?? "", callsign, reg, type, alt: Math.round(alt), gs: Math.round(gs) },
    };
    await upsertEvent(env, ev);
    upserted++;
  }

  await setMeta(env, "last_run:adsb", String(now));
  return upserted;
}
