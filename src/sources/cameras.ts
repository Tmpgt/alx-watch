// Traffic camera index. Cameras near the Alexandria area are stored in D1 so
// the frontend can show live snapshots next to an incident ("see the scene").

import { BBOX_WIDE, VDOT_CAMERAS_URL } from "../config";
import { inBBox } from "../geo";
import { setMeta, type EnvLike } from "../ingest";

interface CamFeature {
  id?: string;
  geometry?: { type?: string; coordinates?: [number, number] };
  properties?: {
    description?: string;
    name?: string;
    route?: string;
    direction?: string;
    image_url?: string;
    jurisdiction?: string;
    active?: boolean;
  };
}

export async function runCameras(env: EnvLike): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let data: { features?: CamFeature[] };
  try {
    const res = await fetch(VDOT_CAMERAS_URL, {
      headers: { "User-Agent": "ALXWatch/1.0" },
    });
    if (!res.ok) return 0;
    data = (await res.json()) as { features?: CamFeature[] };
  } catch {
    return 0;
  }

  const rows: {
    id: string;
    name: string;
    description: string;
    route: string;
    direction: string;
    lat: number;
    lon: number;
    image_url: string;
    jurisdiction: string;
    updated: number;
  }[] = [];

  for (const f of data.features ?? []) {
    const [lon, lat] = f.geometry?.coordinates ?? [null, null];
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    if (!inBBox(lat, lon, BBOX_WIDE)) continue;
    const p = f.properties ?? {};
    const id = String(f.id ?? p.name ?? `${lat},${lon}`);
    rows.push({
      id,
      name: p.name ?? "",
      description: p.description ?? "",
      route: p.route ?? "",
      direction: p.direction ?? "",
      lat,
      lon,
      image_url: p.image_url ?? "",
      jurisdiction: p.jurisdiction ?? "",
      updated: now,
    });
  }

  if (rows.length > 0) {
    const stmts = [
      env.DB.prepare("DELETE FROM cameras"),
      ...rows.map((r) =>
        env.DB.prepare(
          `INSERT INTO cameras (id, name, description, route, direction, lat, lon, image_url, jurisdiction, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          r.id, r.name, r.description, r.route, r.direction,
          r.lat, r.lon, r.image_url, r.jurisdiction, r.updated
        )
      ),
    ];
    await env.DB.batch(stmts);
  }

  await setMeta(env, "last_run:cameras", String(now));
  return rows.length;
}
