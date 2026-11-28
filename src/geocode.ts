// Address geocoding via the US Census geocoder (free, keyless).
// Results are cached in KV for 60 days.

import { normalizeAddress } from "./geo";

export interface EnvLike {
  KV: KVNamespace;
}

export async function geocode(
  env: EnvLike,
  address: string
): Promise<{ lat: number; lon: number; matched: string } | null> {
  if (!address) return null;

  const key = "geo:" + normalizeAddress(address);
  const cached = await env.KV.get(key, "json");
  if (cached) return cached as { lat: number; lon: number; matched: string };

  // The Census geocoder expects a US address; our inputs are Alexandria-specific.
  const full = /alexandria/i.test(address) ? address : `${address}, Alexandria, VA`;
  const url =
    "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress" +
    "?benchmark=Public_AR_Current&format=json&address=" +
    encodeURIComponent(full);

  try {
    const res = await fetch(url, { headers: { "User-Agent": "ALXWatch/1.0" } });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: { addressMatches?: { coordinates?: { x: number; y: number }; matchedAddress?: string }[] };
    };
    const match = data.result?.addressMatches?.[0];
    if (match?.coordinates && typeof match.coordinates.x === "number") {
      const out = {
        lat: match.coordinates.y,
        lon: match.coordinates.x,
        matched: match.matchedAddress ?? full,
      };
      await env.KV.put(key, JSON.stringify(out), { expirationTtl: 60 * 86400 });
      return out;
    }
  } catch {
    // geocoder hiccup - just skip
  }
  return null;
}
