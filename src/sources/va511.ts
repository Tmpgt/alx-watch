// VDOT 511 / Iteris ATIS incident feeds (keyless GeoJSON).
// Covers crashes, disabled vehicles, security incidents, weather closures,
// plus Waze crowdsourced crashes and hazards. Filtered to the Alexandria area.

import { BBOX, VA511_FEEDS } from "../config";
import { inBBox } from "../geo";
import { upsertEvent, deactivateMissing, setMeta, type EnvLike, type IncomingEvent } from "../ingest";
import type { Category } from "../classify";

interface Feature {
  id?: string;
  type?: string;
  geometry?: { type?: string; coordinates?: [number, number] };
  properties?: {
    priority?: string;
    route?: string;
    type?: string;
    location?: string;
    message_511?: string;
    icon?: string;
    description?: string;
    pubMillis?: number;
  };
}

export async function runVa511(env: EnvLike): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const seen: string[] = [];
  let upserted = 0;

  for (const feed of VA511_FEEDS) {
    let data: { features?: Feature[] };
    try {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "ALXWatch/1.0" },
      });
      if (!res.ok) continue;
      data = (await res.json()) as { features?: Feature[] };
    } catch {
      continue;
    }

    for (const f of data.features ?? []) {
      const props = f.properties ?? {};
      const [lon, lat] = f.geometry?.coordinates ?? [null, null];
      if (typeof lat !== "number" || typeof lon !== "number") continue;
      if (!inBBox(lat, lon, BBOX)) continue;

      const extId = String(f.id ?? `${feed.id}:${lat},${lon}:${props.type}`);
      seen.push(extId);

      const isWaze = feed.id.startsWith("waze");
      const isWeather = feed.id.startsWith("wx");
      const kind = props.type ?? "Incident";
      const route = props.route ? ` on ${props.route}` : "";
      const title = isWaze ? `${kind} (Waze)${route}` : `${kind}${route}`;
      const summary = props.message_511 ?? props.description ?? props.location ?? "";

      const ev: IncomingEvent = {
        source: "va511",
        sourceLabel: "VDOT 511",
        externalId: extId,
        title,
        summary,
        address: props.location ?? route.trim(),
        lat,
        lon,
        occurredAt: props.pubMillis ? Math.floor(props.pubMillis / 1000) : now,
        active: true,
        category: isWeather ? "weather" : ("traffic" as Category),
        extra: {
          feed: feed.id,
          priority: props.priority ?? "",
          route: props.route ?? "",
          kind,
        },
      };
      await upsertEvent(env, ev);
      upserted++;
    }
  }

  // Any va511 event no longer in the feeds is over.
  await deactivateMissing(env, "va511", seen);
  await setMeta(env, "last_run:va511", String(now));
  return upserted;
}
