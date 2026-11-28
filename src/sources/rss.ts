// News RSS feeds (ALXnow, Alexandria Times, The Zebra, ...).
// Items within the last 2 days are ingested; classification picks out
// fire/police/traffic stories automatically.

import { XMLParser } from "fast-xml-parser";
import { RSS_FEEDS } from "../config";
import { upsertEvent, setMeta, type EnvLike, type IncomingEvent } from "../ingest";

function stripHtml(s: string): string {
  return s
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"')
    .replace(/�\?/g, "'") // mojibake curly apostrophe from some feeds (e.g. The Zebra)
    .replace(/�/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

interface RssItem {
  title?: string;
  link?: string;
  guid?: string | { "#text"?: string };
  description?: string;
  pubDate?: string;
  "dc:creator"?: string;
}

export async function runRss(env: EnvLike): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let upserted = 0;

  for (const feed of RSS_FEEDS) {
    try {
      const res = await fetch(feed.url, { headers: { "User-Agent": "ALXWatch/1.0" } });
      if (!res.ok) continue;
      const xml = await res.text();
      const parsed = new XMLParser({ ignoreAttributes: false }).parse(xml);
      const items: RssItem[] = Array.isArray(parsed?.rss?.channel?.item)
        ? parsed.rss.channel.item
        : [parsed?.rss?.channel?.item].filter(Boolean);
      if (parsed?.feed?.entry) {
        // Atom fallback
        const entries = Array.isArray(parsed.feed.entry) ? parsed.feed.entry : [parsed.feed.entry];
        for (const e of entries) {
          items.push({
            title: e.title,
            link: e.link?.href ?? e.link,
            guid: e.id,
            description: e.summary ?? e.content,
            pubDate: e.published ?? e.updated,
          });
        }
      }

      for (const item of items) {
        if (!item?.title) continue;
        const link =
          typeof item.link === "string" ? item.link : item.guid ? (typeof item.guid === "string" ? item.guid : item.guid?.["#text"]) : undefined;
        if (!link) continue;

        const pubTime = item.pubDate ? Math.floor(new Date(item.pubDate).getTime() / 1000) : NaN;
        const occurredAt = Number.isFinite(pubTime) ? pubTime : now;
        // Skip old items (re-published backlogs etc.)
        if (now - occurredAt > 2 * 86400) continue;

        const summary = stripHtml(item.description ?? "");
        const ev: IncomingEvent = {
          source: `rss:${feed.id}`,
          sourceLabel: feed.label,
          externalId: link,
          title: stripHtml(item.title).slice(0, 250),
          summary,
          occurredAt,
          active: now - occurredAt < 14 * 3600,
          url: link,
          category: "news",
        };
        await upsertEvent(env, ev);
        upserted++;
      }
    } catch {
      // feed failure - skip to next
    }
  }

  await setMeta(env, "last_run:rss", String(now));
  return upserted;
}
