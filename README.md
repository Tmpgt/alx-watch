# ALX Watch 🔥

**What's happening in Alexandria, VA — right now.**

A free, serverless website that watches every public source it can find for live
incidents in Alexandria, Virginia: fire/EMS dispatch, traffic incidents, weather
alerts, police activity, helicopters, scanner audio, local news, and neighbor
reports — plotted on a heatmap with a live feed, severity highlighting, traffic
camera snapshots near incidents, and optional push notifications for critical events.

**Total cost: $0/month. No credit card, no server.**

---

## How it works

```
                       ┌────────────────────────────────────────────┐
                       │        Cloudflare Workers (free)           │
                       │  cron every 1-10 min:                      │
                       │   • VDOT 511 incident feeds (incl. Waze)   │
                       │   • National Weather Service (VAZ054)      │
                       │   • Helicopter watch (ADS-B / adsb.lol)    │
                       │   • News RSS (ALXnow, Times, Zebra)        │
                       │   • Traffic camera index                   │
                       │  -> classify severity -> geocode           │
                       │  -> Cloudflare D1 (SQL) + KV cache         │
                       └───────────────┬────────────────────────────┘
                                       │ /api/*
        ┌──────────────────────────────┴──────────────────┐
        │                                                  │
┌───────▼──────────┐                              ┌────────▼──────────────┐
│ Cloudflare Pages │   optional (free)            │ GitHub Actions bot    │
│ (static site)    │◄─────────────────────────────│ • PulsePoint (AFD)    │
│ heatmap + feed   │   POST /api/ingest           │ • OpenMHz scanner     │
└──────────────────┘                              │   audio -> Whisper    │
                                                  │   -> "3 trucks @ W    │
                                                  │   Taylor Run Pkwy"    │
                                                  └───────────────────────┘
```

### Data sources

| Source | What it gives you | Update | Auth |
|---|---|---|---|
| **VDOT 511 / Iteris** (keyless GeoJSON feeds) | Crashes, disabled vehicles, road closures, security incidents, weather closures, **Waze reports** | ~2 min | none |
| **National Weather Service** (`api.weather.gov`, zone VAZ054) | Severe weather, flood, tornado alerts (geometry-filtered to Alexandria) | ~2 min | none |
| **ADS-B (adsb.lol)** | Low-flying helicopters over town (police/news choppers are often the first sign) | ~2 min | none |
| **News RSS** (ALXnow, Alexandria Times, The Zebra) | Local reporting with addresses & context | ~3 min | none |
| **Neighbor reports** | "I see fire trucks on W Taylor Run" — posted by anyone on the site | realtime | rate-limited per IP |
| **PulsePoint** *(optional bot)* | Live Alexandria Fire Dept dispatch (call type + address + units) | ~5 min | headless browser |
| **OpenMHz scanner** *(optional bot)* | Alexandria trunked radio per-call audio, auto-transcribed with Whisper, addresses parsed | ~5 min | headless browser |

Every event gets a **severity** (critical → info) from keyword classification,
is **geocoded** (US Census geocoder, cached), and lands on the heatmap + feed.

### Privacy

- No accounts, no tracking, no personal data stored.
- Your address is never part of this project — nothing in the code, config, or
  site refers to any private location. The site shows *public* incident data.
- Neighbor reports are rate-limited per IP (5/hour) with a spam honeypot.

---

## Deploying (about 10 minutes)

### Prerequisites

- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account
- [Node.js](https://nodejs.org) 18+ on your computer

### 1. Install & login

```bash
npm install
npx wrangler login
```

### 2. Create the database and KV namespace

```bash
npx wrangler d1 create alx-watch-db
npx wrangler kv namespace create ALX_WATCH_KV
```

Paste the printed IDs into `wrangler.toml` where it says
`REPLACE_WITH_D1_ID` / `REPLACE_WITH_KV_ID`.

### 3. Create the tables

```bash
npx wrangler d1 execute alx-watch-db --file=migrations/0001_init.sql
```

### 4. Configure secrets

```bash
# Key the scanner bot uses to post events (any random string)
npx wrangler secret put INGEST_KEY

# OPTIONAL: push notifications for critical events via ntfy.sh (free).
# Pick an unguessable topic name, then install the ntfy app and subscribe to it.
npx wrangler secret put NTFY_TOPIC
```

### 5. Deploy the worker (API + cron scrapers)

```bash
npx wrangler deploy
```

You now have an API at `https://alx-watch.<your-subdomain>.workers.dev`.

### 6. Point the site at your API

Edit `site/app.js` and set:

```js
const DEFAULT_API = "https://alx-watch.<your-subdomain>.workers.dev";
```

### 7. Deploy the website (Cloudflare Pages)

```bash
npx wrangler pages deploy site --project-name alx-watch
```

Your site is live at `https://alx-watch.pages.dev` (the exact subdomain depends
on your account — set it in `wrangler.toml` → `SITE_URL` too).

### 8. Verify

- Open your site — you should see the map and feed.
- Check `https://alx-watch.<your-subdomain>.workers.dev/api/health` → `{"ok":true}`.
- Within a couple of minutes the feed will show NWS alerts, news items, and any
  current 511 incidents (late nights in Alexandria are quiet — that's normal).

---

## Optional: fire/EMS dispatch + scanner transcription bot

The core site already answers "what's that traffic/weather/news". For the
original question — *"what are those fire trucks doing?"* — add the bot, which
gets Alexandria Fire Dept's **live PulsePoint dispatch** and transcribes
**scanner audio** from the OpenMHz archive of Alexandria's radio system.

It runs on **GitHub Actions**, which is free for **public** repositories
(unlimited minutes). The repo contains no secrets — everything is in GitHub
secrets.

1. Push this project to GitHub (public repo recommended for unlimited minutes;
   private repos only get 2000 min/month, so raise the cron interval).
2. In your repo: **Settings → Secrets and variables → Actions**, add:
   - `INGEST_URL` = `https://alx-watch.<your-subdomain>.workers.dev`
   - `INGEST_KEY` = the same value you set in step 4
3. **Actions** tab → enable workflows (they're disabled for forked/new repos).
4. Run the workflow once manually (`Run workflow`) and check the logs.
5. Every 5 minutes after that, dispatch calls appear in the feed as
   "PulsePoint (AFD)" and "Scanner (OpenMHz)" events.

Tuning knobs (env in `bot/.env` or the workflow):

| Variable | Default | Meaning |
|---|---|---|
| `PULSEPOINT_AGENCY` | auto-detected | Alexandria FD agency id on PulsePoint |
| `OPENMHZ_SYSTEM` | `alex` | OpenMHz system id for Alexandria's radio |
| `WHISPER_MODEL` | `tiny.en` | transcription model (`base.en` = better, slower) |

---

## Local development

```bash
npm run dev                    # wrangler dev server (API) on :8787
npx wrangler d1 execute alx-watch-db --local --file=migrations/0001_init.sql
# test cron scraping while dev server runs:
curl -X POST "http://127.0.0.1:8787/cdn-cgi/local/explorer/api/local/scheduled?worker=alx-watch" \
     -H "Content-Type: application/json" -d '{"cron":"*/2 * * * *"}'

# serve the site locally and point it at the dev API:
python -m http.server 8000 --directory site
# open http://localhost:8000/?api=http://127.0.0.1:8787
```

Secrets for local dev go in `.dev.vars` (see `.dev.vars.example`).

---

## API

| Endpoint | Description |
|---|---|
| `GET /api/events?since=&limit=&categories=&minSeverity=&active=&q=` | Event list (severity-ranked, newest first) |
| `GET /api/cameras?lat=&lon=&n=3` | Nearest traffic cameras with snapshot URLs |
| `GET /api/stats` | Counts by category/severity (24h) |
| `GET /api/health` | Liveness |
| `POST /api/report` | Neighbor report (`{text}`) - rate limited |
| `POST /api/ingest` | Bot ingestion (`X-Ingest-Key` header) |

---

## Notes, limits & ideas

- **Source latency**: 511/weather/air update within ~2 min; news within minutes-to-hours;
  PulsePoint/scanner (bot) within ~5 min. A dispatch call usually appears on
  PulsePoint within a minute or two of the tones going out.
- **Free-tier limits** (Cloudflare): 100k requests/day, D1 5GB, Workers AI not used
  by the core site. This site uses a tiny fraction.
- **Quiet periods**: late nights produce almost nothing — the feed goes empty and
  that's correct behavior, not a bug.
- Ideas for later: ntfy topic per-category, email digests, historical heatmaps,
  filtering by neighborhood, embeddable widget for Nextdoor-style sharing,
  VDOT camera stream embeds in popups, Citizen-style radius alerts.
- In an emergency always call 911 — this site is informational and can lag or miss things.

## Credits

Data: VDOT 511 (Iteris), National Weather Service, adsb.lol, ALXnow, Alexandria
Times, The Zebra, PulsePoint, OpenMHz, and your neighbors.
Map: OpenStreetMap contributors, CARTO dark tiles, Leaflet + leaflet.heat.
