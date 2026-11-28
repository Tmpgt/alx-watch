"""
ALX Watch scanner bot (optional)

Runs on a GitHub Actions schedule and feeds the ALX Watch Cloudflare Worker:

  1. PulsePoint  - live Fire/EMS dispatch for the Alexandria (VA) fire agency.
                   The PulsePoint API sits behind an AWS WAF JS challenge, so we
                   drive a real headless Chromium browser (which passes the
                   challenge) and fetch the API from inside the page context.

  2. OpenMHz     - per-call radio audio archives for the "alex" trunked system.
                   New fire/EMS dispatch calls are downloaded and transcribed
                   locally with faster-whisper, addresses are parsed out of the
                   transcript, and the result is posted as an event.

Everything is best-effort: any failure in one part does not stop the rest.

Env vars:
  INGEST_URL        worker base URL, e.g. https://alx-watch.YOURSUB.workers.dev
  INGEST_KEY        the X-Ingest-Key secret configured on the worker
  PULSEPOINT_AGENCY optional: PulsePoint agency id for Alexandria FD (auto-detected)
  OPENMHZ_SYSTEM    default "alex"
  WHISPER_MODEL     default "tiny.en" (tiny.en / base.en / small.en)
"""

import base64
import json
import os
import re
import sys
import tempfile
import time
import urllib.request

INGEST_URL = (os.environ.get("INGEST_URL") or "").rstrip("/")
INGEST_KEY = os.environ.get("INGEST_KEY") or ""
OPENMHZ_SYSTEM = os.environ.get("OPENMHZ_SYSTEM") or "alex"
WHISPER_MODEL = os.environ.get("WHISPER_MODEL") or "tiny.en"

if not INGEST_URL or not INGEST_KEY:
    print("INGEST_URL and INGEST_KEY are required", file=sys.stderr)
    sys.exit(2)

events: list[dict] = []


def post_events():
    if not events:
        return 0
    body = json.dumps({"events": events}).encode()
    req = urllib.request.Request(
        INGEST_URL + "/api/ingest",
        data=body,
        headers={"Content-Type": "application/json", "X-Ingest-Key": INGEST_KEY},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        res = json.loads(r.read())
    print(f"ingest: posted {len(events)} events, {res.get('created', 0)} new")
    n = len(events)
    events.clear()
    return n


def add_event(ev: dict):
    events.append(ev)
    if len(events) >= 25:
        post_events()


# ----------------------------------------------------------------------------
# PulsePoint via headless Chromium
# ----------------------------------------------------------------------------

def page_json_fetch(page, url: str):
    """Fetch JSON from inside the page context. Prefers the page's
    AwsWafIntegration (which signs requests so they pass the AWS WAF challenge);
    falls back to a plain credentialed fetch (for Cloudflare-challenged sites,
    where the browser's own cookies are what matter)."""
    js = (
        "async (url) => {"
        "  const waf = window.AwsWafIntegration;"
        "  const run = (waf && typeof waf.fetch === 'function')"
        "    ? waf.fetch(url, {method:'GET'})"
        "    : fetch(url, {credentials:'include'});"
        "  const r = await run;"
        "  if (!r.ok) { const b = await r.text(); return {__error: r.status, __body: b.slice(0, 300)}; }"
        "  const txt = await r.text();"
        "  try { return JSON.parse(txt); } catch { return {__error:'json', __body: txt.slice(0, 300)}; }"
        "}"
    )
    return page.evaluate(js, url)


def fetch_pulsepoint(page) -> int:
    n = 0
    try:
        print("pulsepoint: loading web.pulsepoint.org ...")
        page.goto("https://web.pulsepoint.org/", wait_until="domcontentloaded", timeout=45000)
        # AWS WAF JS challenge resolves itself within a few seconds.
        page.wait_for_timeout(6000)

        agencies = page_json_fetch(page, "https://api.pulsepoint.org/v1/webapp?resource=agencies")
        if isinstance(agencies, dict) and "__error" in agencies:
            print(f"pulsepoint: agencies fetch failed with {agencies['__error']}")
            return 0

        agency_id = os.environ.get("PULSEPOINT_AGENCY")
        if not agency_id:
            blob = json.dumps(agencies).lower()
            for a in _as_list(agencies):
                if not isinstance(a, dict):
                    continue
                s = json.dumps(a).lower()
                if "alexandria" in s and "fire" in s and "va" in s:
                    for key in ("agencyid", "agency_id", "id", "agency", "key", "agencykey"):
                        if a.get(key):
                            agency_id = str(a[key])
                            break
                    if agency_id:
                        print(f"pulsepoint: detected agency {agency_id} ({a.get('agencyname') or a.get('name')})")
                        break
            if not agency_id and "alexandria" in blob:
                print("pulsepoint: alexandria appears in agency list but fire agency not matched; "
                      "set PULSEPOINT_AGENCY manually")
                return 0
        if not agency_id:
            print("pulsepoint: no agency id found")
            return 0

        data = page_json_fetch(
            page,
            f"https://api.pulsepoint.org/v1/webapp?resource=incidents&agencyid={agency_id}",
        )
        if isinstance(data, dict) and "__error" in data:
            print(f"pulsepoint: incidents fetch failed with {data['__error']}")
            return 0

        inc = data.get("incidents", data) if isinstance(data, dict) else {}
        active = inc.get("active") or []
        recent = inc.get("recent") or []

        seen = set()
        for kind, lst in (("active", active), ("recent", recent)):
            for c in lst[:30]:
                if not isinstance(c, dict):
                    continue
                num = str(c.get("incidentNumber") or c.get("incident_number") or c.get("id") or "")
                if not num or num in seen:
                    continue
                seen.add(num)

                calltype = c.get("callType") or {}
                if isinstance(calltype, dict):
                    type_desc = calltype.get("description") or calltype.get("name") or calltype.get("category") or "Incident"
                else:
                    type_desc = str(calltype or "Incident")
                addr = c.get("address") or c.get("fullAddress") or ""
                lat = c.get("lat")
                lon = c.get("lon") or c.get("lng")
                ts = _parse_time(c.get("receivedTime") or c.get("received_time") or c.get("updatedTime"))
                disp = c.get("determinant") or c.get("agencyIncidentCallType") or ""
                units = [u.get("id") for u in (c.get("units") or []) if isinstance(u, dict) and u.get("id")]

                title = f"{type_desc}"
                if addr:
                    title += f" — {addr}"
                if units:
                    title += f" [{', '.join(units[:4])}]"

                add_event({
                    "source": "pulsepoint",
                    "sourceLabel": "PulsePoint (AFD)",
                    "externalId": f"pp:{num}",
                    "title": title[:280],
                    "summary": f"Live Fire/EMS dispatch: {type_desc}{(' — ' + disp) if disp else ''}.",
                    "address": str(addr)[:200],
                    "lat": lat if isinstance(lat, (int, float)) else None,
                    "lon": lon if isinstance(lon, (int, float)) else None,
                    "occurredAt": ts,
                    "active": kind == "active",
                    "category": _category_for(type_desc),
                    "extra": {"incidentNumber": num, "units": units, "determinant": str(disp)},
                })
                n += 1
        print(f"pulsepoint: {len(active)} active, {len(recent)} recent -> {n} events")
    except Exception as e:  # noqa: BLE001
        print(f"pulsepoint: error: {e}")
    return n


def _as_list(x):
    if isinstance(x, list):
        return x
    if isinstance(x, dict):
        for k in ("agencies", "data", "items", "results"):
            if isinstance(x.get(k), list):
                return x[k]
    return []


def _parse_time(t):
    if not t:
        return int(time.time())
    try:
        return int(time.mktime(time.strptime(t[:19], "%Y-%m-%dT%H:%M:%S")))
    except Exception:  # noqa: BLE001
        return int(time.time())


# ----------------------------------------------------------------------------
# OpenMHz scanner audio -> whisper transcription
# ----------------------------------------------------------------------------

ADDRESS_RE = re.compile(
    r"\b(\d{1,5}\s+(?:[NSEW]\s+)?(?:[A-Z][A-Za-z0-9.'\-]*(?:\s+[A-Z][A-Za-z0-9.'\-]*){0,3})"
    r"\s+(?:st|street|ave|avenue|rd|road|dr|drive|pkwy|parkway|ln|lane|blvd|boulevard|"
    r"hwy|highway|ct|court|ter|terrace|pl|place|cir|circle|run|row|alley|sq|square)\b)",
    re.IGNORECASE,
)

FIRE_KW = re.compile(r"\b(fire|smoke|burning|flames|alarm|hazmat|gas leak|explosion|rescue|entrapment|water rescue)\b", re.I)
MEDICAL_KW = re.compile(r"\b(cardiac arrest|cpr|unconscious|overdose|seizure|stroke|breathing|fall|medical|ems|medic|injury|injured)\b", re.I)
POLICE_KW = re.compile(r"\b(shooting|shots fired|stabbing|robbery|assault|burglary|pursuit|suspect|gun)\b", re.I)
TRAFFIC_KW = re.compile(r"\b(crash|accident|collision|vehicle|overturned|entrapment)\b", re.I)
DISPATCH_TG = re.compile(r"dispatch|fire|ems|rescue|medic", re.I)


def _category_for(text: str) -> str:
    t = text or ""
    if POLICE_KW.search(t):
        return "police"
    if FIRE_KW.search(t) or TRAFFIC_KW.search(t):
        return "fire"
    if MEDICAL_KW.search(t):
        return "medical"
    return "other"


def _severity_for(text: str, category: str) -> str:
    t = text or ""
    if re.search(r"working fire|2nd alarm|second alarm|entrapment|hazmat|explosion|"
                 r"shooting|shots fired|stabbing|cardiac arrest|water rescue|not breathing", t, re.I):
        return "critical" if category in ("fire", "police") else "high"
    if re.search(r"fire|smoke|alarm|rescue|crash|accident|overdose|unconscious|pursuit", t, re.I):
        return "high"
    return "moderate"


def fetch_openmhz(page) -> int:
    n = 0
    try:
        print(f"openmhz: loading system/{OPENMHZ_SYSTEM} ...")
        page.goto(f"https://openmhz.com/system/{OPENMHZ_SYSTEM}", wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(7000)  # let any Cloudflare challenge resolve

        tgs = page_json_fetch(page, f"https://api.openmhz.com/{OPENMHZ_SYSTEM}/talkgroups")
        if isinstance(tgs, dict) and "__error" in tgs:
            print(f"openmhz: talkgroups fetch failed with {tgs['__error']}")
            return 0
        tg_info = {}
        for t in _as_list(tgs):
            if isinstance(t, dict):
                tg_info[str(t.get("talkgroup") or t.get("id"))] = t

        calls = page_json_fetch(page, f"https://api.openmhz.com/{OPENMHZ_SYSTEM}/calls?time=900")
        if isinstance(calls, dict) and "__error" in calls:
            print(f"openmhz: calls fetch failed with {calls['__error']}")
            return 0
        call_list = calls.get("calls") if isinstance(calls, dict) else _as_list(calls)
        if not call_list:
            print("openmhz: no recent calls")
            return 0

        # interest = fire/EMS/police dispatch talkgroups only
        interesting = []
        for c in call_list[:40]:
            if not isinstance(c, dict):
                continue
            tg = str(c.get("talkgroup") or "")
            info = tg_info.get(tg, {})
            desc = " ".join(str(x) for x in (
                info.get("alpha_tag"), info.get("description"), info.get("group"), c.get("talkgroup_alpha_tag"), c.get("talkgroup_description")
            ) if x)
            if DISPATCH_TG.search(desc):
                interesting.append((c, info, desc))
        print(f"openmhz: {len(call_list)} calls, {len(interesting)} dispatch-related")

        import importlib
        fw = importlib.import_module("faster_whisper")
        model = fw.WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")

        for c, info, desc in interesting[:10]:
            st = int(c.get("start_time") or 0)
            tg = str(c.get("talkgroup") or "")
            call_id = c.get("_id") or f"{st}-{tg}"

            audio_url = c.get("audio") or c.get("audio_url")
            if not audio_url:
                audio_url = f"https://api.openmhz.com/{OPENMHZ_SYSTEM}/audio/{st}-{tg}.m4a"
            if not audio_url.startswith("http"):
                audio_url = "https://api.openmhz.com" + audio_url

            b64 = page.evaluate(
                "async (u) => {"
                "  try { const r = await fetch(u, {credentials:'include'});"
                "        if (!r.ok) return null;"
                "        const b = await r.arrayBuffer();"
                "        let s=''; const x=new Uint8Array(b);"
                "        for (let i=0;i<x.length;i+=8192) s+=String.fromCharCode.apply(null, x.subarray(i, i+8192));"
                "        return btoa(s); } catch(e){ return null; }"
                "}",
                audio_url,
            )
            if not b64:
                continue

            audio = base64.b64decode(b64)
            if len(audio) < 2000:
                continue

            tmp = os.path.join(tempfile.gettempdir(), f"alx_{call_id}.m4a")
            with open(tmp, "wb") as f:
                f.write(audio)
            try:
                segments, info_ = model.transcribe(tmp, language="en", vad_filter=True, beam_size=1)
                text = " ".join(s.text.strip() for s in segments).strip()
            except Exception as e:  # noqa: BLE001
                print(f"openmhz: transcribe failed for {call_id}: {e}")
                continue
            finally:
                try:
                    os.remove(tmp)
                except OSError:
                    pass

            if len(text) < 12:
                continue

            m = ADDRESS_RE.search(text)
            addr = " ".join(w.capitalize() if w.isupper() else w for w in m.group(1).split()) if m else ""
            category = _category_for(text)
            severity = _severity_for(text, category)
            tg_label = (info.get("alpha_tag") or desc or f"TG {tg}")[:60]

            add_event({
                "source": "openmhz",
                "sourceLabel": "Scanner (OpenMHz)",
                "externalId": f"om:{call_id}",
                "title": (text[:220] + ("…" if len(text) > 220 else "")),
                "summary": f"Scanner dispatch audio transcript ({tg_label}). Auto-transcribed - may contain errors.",
                "address": addr,
                "occurredAt": st,
                "active": True,
                "category": category,
                "severity": severity,
                "extra": {"callId": call_id, "talkgroup": tg, "talkgroupLabel": tg_label, "duration": c.get("call_length")},
            })
            n += 1
        print(f"openmhz: {n} transcribed events")
    except Exception as e:  # noqa: BLE001
        print(f"openmhz: error: {e}")
    return n


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------

def main():
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
        )
        ctx = browser.new_context(
            user_agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            viewport={"width": 1366, "height": 900},
        )
        page = ctx.new_page()

        t0 = time.time()
        fetch_pulsepoint(page)
        post_events()
        if time.time() - t0 < 240:  # keep within the workflow budget
            fetch_openmhz(page)
        post_events()

        browser.close()

    print(f"bot finished in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
