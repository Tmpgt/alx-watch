// Shared ingestion pipeline used by cron scrapers and the external scanner bot.

import { classify, maxSeverity, type Category, type Severity } from "./classify";
import { geocode } from "./geocode";
import { ACTIVE_TTL } from "./config";
import { notifyCritical } from "./notify";

export interface IncomingEvent {
  source: string; // va511 | nws | rss:<id> | adsb | community | pulsepoint | openmhz
  sourceLabel: string;
  externalId: string;
  title: string;
  summary?: string;
  address?: string;
  lat?: number;
  lon?: number;
  url?: string;
  occurredAt?: number; // unix seconds
  category?: Category;
  severity?: Severity;
  active?: boolean; // default true
  extra?: Record<string, unknown>;
}

export interface EnvLike {
  DB: D1Database;
  KV: KVNamespace;
  NTFY_TOPIC?: string;
  SITE_URL?: string;
}

interface EventRow {
  id: string;
  source: string;
  category: Category;
  severity: Severity;
  lat: number | null;
  lon: number | null;
  active: number;
}

export interface UpsertResult {
  id: string;
  created: boolean;
  severity: Severity;
  category: Category;
  critical: boolean;
}

export async function upsertEvent(env: EnvLike, ev: IncomingEvent): Promise<UpsertResult> {
  const now = Math.floor(Date.now() / 1000);
  const id = `${ev.source}:${ev.externalId}`;
  const occurredAt = ev.occurredAt ?? now;
  const title = String(ev.title ?? "").slice(0, 300);
  const summary = String(ev.summary ?? "").slice(0, 2000);
  const address = String(ev.address ?? "").slice(0, 200);

  // Classify from text
  const text = `${title} ${summary} ${address}`;
  const cls = classify(text, ev.category, ev.severity);

  // Geocode when we have an address but no coordinates
  let lat = ev.lat ?? null;
  let lon = ev.lon ?? null;
  if ((lat === null || lon === null || lat === undefined || lon === undefined) && address) {
    const g = await geocode(env, address);
    if (g) {
      lat = g.lat;
      lon = g.lon;
    }
  }
  if (lat === undefined) lat = null;
  if (lon === undefined) lon = null;

  const existing = await env.DB.prepare(
    "SELECT id, source, category, severity, lat, lon, active FROM events WHERE id = ?"
  )
    .bind(id)
    .first<EventRow>();

  if (existing) {
    const severity = maxSeverity(existing.severity as Severity, cls.severity);
    await env.DB.prepare(
      `UPDATE events SET
         title = ?, summary = ?, address = ?,
         lat = COALESCE(?, lat), lon = COALESCE(?, lon),
         url = CASE WHEN ? != '' THEN ? ELSE url END,
         severity = ?, category = ?,
         last_seen = ?, active = ?,
         extra = CASE WHEN ? != '{}' THEN ? ELSE extra END
       WHERE id = ?`
    )
      .bind(
        title,
        summary,
        address,
        lat,
        lon,
        ev.url ?? "",
        ev.url ?? "",
        severity,
        cls.category,
        now,
        ev.active === false ? 0 : 1,
        JSON.stringify(ev.extra ?? {}),
        JSON.stringify(ev.extra ?? {}),
        id
      )
      .run();
    return { id, created: false, severity, category: cls.category, critical: false };
  }

  const active = ev.active === false ? 0 : 1;
  await env.DB.prepare(
    `INSERT INTO events
       (id, source, source_label, category, severity, title, summary, address, lat, lon, url,
        occurred_at, first_seen, last_seen, active, extra)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      ev.source,
      ev.sourceLabel,
      cls.category,
      cls.severity,
      title,
      summary,
      address,
      lat,
      lon,
      ev.url ?? "",
      occurredAt,
      now,
      now,
      active,
      JSON.stringify(ev.extra ?? {})
    )
    .run();

  const critical = cls.severity === "critical" || (cls.severity === "high" && cls.category === "fire");
  if (critical) {
    await notifyCritical(env, { id, title, severity: cls.severity, address, category: cls.category });
  }

  return { id, created: true, severity: cls.severity, category: cls.category, critical };
}

// Mark events of a given source that were NOT seen in the latest poll as inactive.
export async function deactivateMissing(
  env: EnvLike,
  sourcePrefix: string,
  seenIds: string[]
): Promise<void> {
  const rows = await env.DB.prepare(
    "SELECT id FROM events WHERE source LIKE ? AND active = 1"
  )
    .bind(sourcePrefix + "%")
    .all<{ id: string }>();

  const seen = new Set(seenIds.map((x) => `${sourcePrefix}:${x}`));
  const stale = rows.results.filter((r) => !seen.has(r.id)).map((r) => r.id);
  if (stale.length === 0) return;

  await env.DB.prepare(
    `UPDATE events SET active = 0 WHERE id IN (${stale.map(() => "?").join(",")})`
  )
    .bind(...stale)
    .run();
}

// Expire events whose TTL has passed and prune old history.
export async function expireAndPrune(env: EnvLike, historyDays: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const bySource: { source: string; ttl: number }[] = Object.entries(ACTIVE_TTL).map(
    ([source, ttl]) => ({ source, ttl })
  );

  let expired = 0;
  for (const { source, ttl } of bySource) {
    const cutoff = now - ttl;
    const r = await env.DB.prepare(
      "UPDATE events SET active = 0 WHERE active = 1 AND source LIKE ? AND last_seen < ?"
    )
      .bind(source === "rss" ? "rss%" : source + "%", cutoff)
      .run();
    expired += r.meta.changes;
  }

  const pruneBefore = now - historyDays * 86400;
  const p = await env.DB.prepare(
    "DELETE FROM events WHERE active = 0 AND last_seen < ?"
  )
    .bind(pruneBefore)
    .run();

  return expired + p.meta.changes;
}

export async function setMeta(env: EnvLike, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO meta (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated"
  )
    .bind(key, value, Math.floor(Date.now() / 1000))
    .run();
}
