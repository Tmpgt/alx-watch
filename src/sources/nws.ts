// National Weather Service alerts for the Alexandria forecast zone (VAZ054).
// Alerts are filtered to those whose geometry touches the city bbox.

import { BBOX, NWS_ZONE } from "../config";
import { geometryCenter, polygonTouchesBBox } from "../geo";
import { upsertEvent, setMeta, type EnvLike, type IncomingEvent } from "../ingest";
import type { Severity } from "../classify";

interface NwsFeature {
  id?: string;
  geometry?: unknown;
  properties?: {
    id?: string;
    event?: string;
    headline?: string;
    description?: string;
    severity?: string;
    effective?: string;
    onset?: string;
    ends?: string;
    expires?: string;
    messageType?: string;
  };
}

const SEV_MAP: Record<string, Severity> = {
  Extreme: "critical",
  Severe: "high",
  Moderate: "moderate",
  Minor: "low",
};

export async function runNws(env: EnvLike): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let data: { features?: NwsFeature[] };
  try {
    const res = await fetch(`https://api.weather.gov/alerts/active/zone/${NWS_ZONE}`, {
      headers: { "User-Agent": "ALXWatch/1.0 (personal project)" },
    });
    if (!res.ok) return 0;
    data = (await res.json()) as { features?: NwsFeature[] };
  } catch {
    return 0;
  }

  let upserted = 0;
  for (const f of data.features ?? []) {
    const p = f.properties ?? {};
    if (!p.id) continue;

    // Skip "CANCEL" messages; "Alert" and "Update" are both live conditions.
    if (p.messageType === "Cancel") continue;

    if (f.geometry && !polygonTouchesBBox(f.geometry as never, BBOX)) continue;

    const severity: Severity = SEV_MAP[p.severity ?? ""] ?? "info";
    const title = p.headline || p.event || "Weather Alert";
    const occurredAt = p.onset
      ? Math.floor(new Date(p.onset).getTime() / 1000)
      : p.effective
        ? Math.floor(new Date(p.effective).getTime() / 1000)
        : now;
    const endsAt = p.ends
      ? Math.floor(new Date(p.ends).getTime() / 1000)
      : p.expires
        ? Math.floor(new Date(p.expires).getTime() / 1000)
        : null;

    const center = f.geometry ? geometryCenter(f.geometry) : null;
    const ev: IncomingEvent = {
      source: "nws",
      sourceLabel: "National Weather Service",
      externalId: p.id,
      title,
      summary: (p.description ?? "").replace(/\n+/g, " "),
      occurredAt,
      lat: center?.lat,
      lon: center?.lon,
      category: "weather",
      severity,
      active: endsAt === null || endsAt > now,
      url: `https://api.weather.gov/alerts/${encodeURIComponent(p.id)}`,
      extra: { event: p.event ?? "", ends: endsAt },
    };
    await upsertEvent(env, ev);
    upserted++;
  }

  await setMeta(env, "last_run:nws", String(now));
  return upserted;
}
