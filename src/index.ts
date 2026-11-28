// ALX Watch - Cloudflare Worker
// Public API + cron-driven source scrapers.

import { BBOX_WIDE, DEFAULT_WINDOW_SECONDS, HISTORY_DAYS } from "./config";
import { classify, SEVERITY_RANK, type Severity } from "./classify";
import { haversineKm, inBBox, type Point } from "./geo";
import { upsertEvent, expireAndPrune, setMeta, type EnvLike, type IncomingEvent } from "./ingest";
import { runVa511 } from "./sources/va511";
import { runNws } from "./sources/nws";
import { runRss } from "./sources/rss";
import { runAdsb } from "./sources/adsb";
import { runCameras } from "./sources/cameras";

export interface Env extends EnvLike {
  DB: D1Database;
  KV: KVNamespace;
  INGEST_KEY?: string;
  NTFY_TOPIC?: string;
  SITE_URL?: string;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Ingest-Key",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

const CATEGORIES = new Set([
  "fire", "medical", "police", "traffic", "weather", "news", "air", "community", "other",
]);

// ---------------------------------------------------------------- API routes

async function getEvents(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const now = Math.floor(Date.now() / 1000);
  const since = Number(url.searchParams.get("since") ?? now - DEFAULT_WINDOW_SECONDS);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 250) || 250, 500);

  const categories = (url.searchParams.get("categories") ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => CATEGORIES.has(c));

  const minSev = (url.searchParams.get("minSeverity") ?? "") as Severity;
  const minRank = SEVERITY_RANK[minSev] ?? -1;

  const activeParam = url.searchParams.get("active");
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);

  const clauses: string[] = ["last_seen >= ?"];
  const binds: (string | number)[] = [since];
  if (categories.length > 0) {
    clauses.push(`category IN (${categories.map(() => "?").join(",")})`);
    binds.push(...categories);
  }
  if (minRank >= 0) {
    clauses.push(`severity IN (${Object.entries(SEVERITY_RANK)
      .filter(([, r]) => r >= minRank)
      .map(([s]) => "?")
      .join(",")})`);
    binds.push(...Object.entries(SEVERITY_RANK).filter(([, r]) => r >= minRank).map(([s]) => s));
  }
  if (activeParam === "1") clauses.push("active = 1");
  if (activeParam === "0") clauses.push("active = 0");
  if (q) {
    clauses.push("(title LIKE ? OR summary LIKE ? OR address LIKE ?)");
    const like = `%${q}%`;
    binds.push(like, like, like);
  }

  const sql = `SELECT id, source, source_label, category, severity, title, summary, address,
                      lat, lon, url, occurred_at, first_seen, last_seen, active, extra
               FROM events WHERE ${clauses.join(" AND ")}
               ORDER BY
                 CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'moderate' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
                 last_seen DESC
               LIMIT ${limit}`;

  const rows = await env.DB.prepare(sql)
    .bind(...binds)
    .all();

  const events = (rows.results ?? []).map((r) => {
    const row = r as Record<string, unknown>;
    let extra: Record<string, unknown> = {};
    try {
      extra = JSON.parse(String(row.extra ?? "{}"));
    } catch { /* ignore */ }
    return {
      id: row.id,
      source: row.source,
      sourceLabel: row.source_label,
      category: row.category,
      severity: row.severity,
      title: row.title,
      summary: row.summary,
      address: row.address,
      lat: row.lat,
      lon: row.lon,
      url: row.url,
      occurredAt: row.occurred_at,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      active: row.active === 1,
      extra,
    };
  });

  const metaRows = await env.DB.prepare("SELECT key, value FROM meta WHERE key LIKE 'last_run:%'").all();
  const sources: Record<string, number> = {};
  for (const m of (metaRows.results ?? []) as { key: string; value: string }[]) {
    sources[m.key.replace("last_run:", "")] = Number(m.value) || 0;
  }

  return json({ now, events, sources });
}

async function getCameras(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));
  const n = Math.min(Number(url.searchParams.get("n") ?? 3) || 3, 6);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return json({ error: "lat/lon required" }, 400);
  }
  const d = 0.05;
  const rows = await env.DB.prepare(
    "SELECT id, name, description, route, direction, lat, lon, image_url, jurisdiction FROM cameras WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?"
  )
    .bind(lat - d, lat + d, lon - d, lon + d)
    .all();

  const ref: Point = { lat, lon };
  const cameras = (rows.results ?? [])
    .map((r) => {
      const row = r as Record<string, unknown>;
      return {
        ...row,
        distanceKm: Math.round(haversineKm(ref, { lat: row.lat as number, lon: row.lon as number }) * 10) / 10,
      };
    })
    .sort((a, b) => (a.distanceKm as number) - (b.distanceKm as number))
    .slice(0, n);

  return json({ cameras });
}

async function getStats(env: Env): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const counts = await env.DB.prepare(
    "SELECT category, severity, COUNT(*) AS n FROM events WHERE last_seen > ? GROUP BY category, severity"
  )
    .bind(now - 24 * 3600)
    .all();
  const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE active = 1").first();
  const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first();
  return json({
    active: (active as { n: number })?.n ?? 0,
    total: (total as { n: number })?.n ?? 0,
    byCategorySeverity: counts.results ?? [],
  });
}

async function postReport(req: Request, env: Env, ip: string): Promise<Response> {
  let body: { text?: string; lat?: number; lon?: number; website?: string } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ error: "bad json" }, 400);
  }

  // Honeypot: bots fill this in, humans never see it.
  if (body.website) return json({ ok: true, note: "spam" });

  const text = String(body.text ?? "").trim().slice(0, 400);
  if (text.length < 10) return json({ error: "too short" }, 400);

  // Per-IP rate limit (5 reports/hour)
  const rlKey = `rl:report:${ip}`;
  const count = Number((await env.KV.get(rlKey)) ?? 0);
  if (count >= 5) return json({ error: "rate limited" }, 429);
  await env.KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });

  const lat = Number(body.lat);
  const lon = Number(body.lon);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
  if (hasCoords && !inBBox(lat, lon, BBOX_WIDE)) {
    return json({ error: "location outside the coverage area" }, 400);
  }

  const cls = classify(text, "community");
  const ev: IncomingEvent = {
    source: "community",
    sourceLabel: "Neighbor report",
    externalId: crypto.randomUUID(),
    title: text,
    summary: "Reported by a neighbor. Not verified.",
    lat: hasCoords ? lat : undefined,
    lon: hasCoords ? lon : undefined,
    occurredAt: Math.floor(Date.now() / 1000),
    active: true,
    category: "community",
    severity: cls.severity === "info" ? "low" : cls.severity,
  };
  const res = await upsertEvent(env, ev);
  return json({ ok: true, id: res.id });
}

async function postIngest(req: Request, env: Env): Promise<Response> {
  const key = req.headers.get("X-Ingest-Key") ?? "";
  if (!env.INGEST_KEY || key !== env.INGEST_KEY) {
    return json({ error: "unauthorized" }, 401);
  }
  let body: { events?: IncomingEvent[] } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const events = Array.isArray(body.events) ? body.events.slice(0, 60) : [];
  let created = 0;
  for (const ev of events) {
    if (!ev || !ev.source || !ev.externalId || !ev.title) continue;
    if (!["pulsepoint", "openmhz", "va511", "nws", "community"].includes(ev.source)) continue;
    const r = await upsertEvent(env, {
      ...ev,
      title: String(ev.title).slice(0, 300),
      summary: String(ev.summary ?? "").slice(0, 2000),
      sourceLabel: ev.sourceLabel || ev.source,
    });
    if (r.created) created++;
  }
  return json({ ok: true, created });
}

// ---------------------------------------------------------------- scheduled

async function scheduled(event: ScheduledEvent, env: Env): Promise<void> {
  const cron = event.cron ?? "";
  if (cron.endsWith("*/2 * * * *")) {
    // Fast sources
    await Promise.all([runVa511(env), runNws(env), runAdsb(env)]);
  } else if (cron.endsWith("*/3 * * * *")) {
    await runRss(env);
  } else if (cron.endsWith("*/10 * * * *")) {
    await runCameras(env);
    await expireAndPrune(env, HISTORY_DAYS);
  }
}

// ---------------------------------------------------------------- handler

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/" ) {
      const site = env.SITE_URL || "https://alx-watch.pages.dev";
      return Response.redirect(site, 302);
    }
    if (path === "/api/health") return json({ ok: true, now: Math.floor(Date.now() / 1000) });
    if (path === "/api/events" && req.method === "GET") return getEvents(req, env);
    if (path === "/api/cameras" && req.method === "GET") return getCameras(req, env);
    if (path === "/api/stats" && req.method === "GET") return getStats(env);
    if (path === "/api/report" && req.method === "POST") {
      const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
      return postReport(req, env, ip);
    }
    if (path === "/api/ingest" && req.method === "POST") return postIngest(req, env);

    return json({ error: "not found" }, 404);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(scheduled(event, env));
  },
};
