"""
ALX Watch scanner bot (optional)

Runs on a GitHub Actions schedule and feeds the ALX Watch Cloudflare Worker:

  1. OpenMHz     - per-call radio audio archives for Alexandria's trunked
                   system ("alex"). Fire/EMS + main police dispatch calls are
                   downloaded and transcribed locally with faster-whisper;
                   street addresses are parsed out of the transcript.

  2. PulsePoint  - live Fire/EMS dispatch for Alexandria FD. The API sits
                   behind an AWS WAF JS challenge, so we drive a real headless
                   Chromium browser (which passes the challenge) and fetch the
                   API from inside the page context via AwsWafIntegration.

Everything is best-effort: any failure in one part does not stop the rest.

Env vars:
  INGEST_URL        worker base URL, e.g. https://alx-watch.YOURSUB.workers.dev
  INGEST_KEY        the X-Ingest-Key secret configured on the worker
  PULSEPOINT_AGENCY optional: PulsePoint agency id for Alexandria FD (auto-detected)
  OPENMHZ_SYSTEM    default "alex"
  WHISPER_MODEL     default "tiny.en" (tiny.en / base.en / small.en)
"""

import json
import os
import re
import sys
import tempfile
import time
import urllib.request

# PyAV 19+ (the only version with Python 3.14 wheels) removed the
# `metadata_errors` keyword that faster-whisper still passes to av.open().
# Drop it so transcription works on new PyAV / Python 3.14.
def _patch_av_open():
    import av
    if getattr(av, "_alx_patched", False):
        return
    _orig = av.open

    def _open(*args, **kwargs):
        kwargs.pop("metadata_errors", None)
        return _orig(*args, **kwargs)

    av.open = _open
    av._alx_patched = True


_patch_av_open()

INGEST_URL = (os.environ.get("INGEST_URL") or "").rstrip("/")
INGEST_KEY = os.environ.get("INGEST_KEY") or ""
OPENMHZ_SYSTEM = os.environ.get("OPENMHZ_SYSTEM") or "alex"
WHISPER_MODEL = os.environ.get("WHISPER_MODEL") or "base.en"

if not INGEST_URL or not INGEST_KEY:
    print("INGEST_URL and INGEST_KEY are required", file=sys.stderr)
    sys.exit(2)

events: list[dict] = []

# Remember which call IDs we've already transcribed, so each 5-minute run only
# transcribes genuinely new dispatch audio (big CPU savings).
SEEN_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "seen_calls.json")


def _load_seen():
    try:
        with open(SEEN_FILE) as f:
            return set(json.load(f))
    except Exception:  # noqa: BLE001
        return set()


def _save_seen(seen):
    try:
        with open(SEEN_FILE, "w") as f:
            json.dump(sorted(seen)[-2000:], f)
    except Exception:  # noqa: BLE001
        pass


def post_events():
    if not events:
        return 0
    body = json.dumps({"events": events}).encode()
    req = urllib.request.Request(
        INGEST_URL + "/api/ingest",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Ingest-Key": INGEST_KEY,
            # Cloudflare's browser-integrity check 1010-blocks the default
            # "Python-urllib" user agent, so send a real one.
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            res = json.loads(r.read())
        print(f"ingest: posted {len(events)} events, {res.get('created', 0)} new")
    except urllib.error.HTTPError as e:
        print(f"ingest: HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}")
    except Exception as e:  # noqa: BLE001
        print(f"ingest: error: {e}")
    n = len(events)
    events.clear()
    return n


def add_event(ev: dict):
    events.append(ev)
    if len(events) >= 25:
        post_events()


def _parse_time(t):
    """Parse an ISO-8601 string (or fall back to now)."""
    if not t:
        return int(time.time())
    try:
        return int(time.mktime(time.strptime(t[:19], "%Y-%m-%dT%H:%M:%S")))
    except Exception:  # noqa: BLE001
        return int(time.time())


# ----------------------------------------------------------------------------
# Classification / address parsing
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


# ----------------------------------------------------------------------------
# OpenMHz: talkgroups + calls from page context, audio via direct HTTP
# ----------------------------------------------------------------------------

# Fire ops: AFD dispatch/response. Police: APD 1 (main dispatch). Sheriff: ASO Dispatch.
# (The API pads alpha/description with leading spaces, so we strip before matching.)
INTEREST_RE = re.compile(r"^(AFD.*(disp|response)|APD 1\b|ASO Disp\b)", re.I)


def fetch_openmhz(page, model) -> int:
    n = 0
    captured: dict = {}

    def on_response(resp):
        # Capture the data the app itself fetches to render the page. The app's
        # own requests carry the challenge cookie, so this is more reliable than
        # issuing our own fetches (which Cloudflare flags and re-challenges).
        if "api.openmhz.com" not in resp.url or resp.status != 200:
            return
        try:
            body = resp.json()
        except Exception:  # noqa: BLE001
            return
        if "/talkgroups" in resp.url and isinstance(body.get("talkgroups"), dict):
            captured["talkgroups"] = body["talkgroups"]
        elif "/calls" in resp.url and isinstance(body.get("calls"), list):
            captured["calls"] = body["calls"]

    try:
        print(f"openmhz: loading system/{OPENMHZ_SYSTEM} ...")
        page.on("response", on_response)
        page.goto(f"https://openmhz.com/system/{OPENMHZ_SYSTEM}",
                  wait_until="domcontentloaded", timeout=45000)
        # Wait until the challenge resolves and the app renders its call table.
        try:
            page.wait_for_function(
                "document.body && document.body.innerText.includes('Dispatch')",
                timeout=30000,
            )
        except Exception:  # noqa: BLE001
            page.wait_for_timeout(8000)
        # Wait for BOTH calls and talkgroups to be captured (the app fetches
        # calls first, then talkgroups, then re-fetches calls).
        for _ in range(12):
            if captured.get("calls") is not None and captured.get("talkgroups") is not None:
                break
            page.wait_for_timeout(1200)
    finally:
        try:
            page.remove_listener("response", on_response)
        except Exception:  # noqa: BLE001
            pass

    tgs = captured.get("talkgroups") or {}
    calls = captured.get("calls") or []
    if not isinstance(tgs, dict) or not tgs:
        print("openmhz: no talkgroups captured")
        return 0

    interest = set()
    for num, info in tgs.items():
        if not isinstance(info, dict):
            continue
        alpha = " ".join(str(x).strip() for x in (info.get("alpha"), info.get("description")) if x)
        if INTEREST_RE.search(alpha):
            interest.add(str(num))
    print(f"openmhz: {len(interest)} dispatch talkgroups of interest: {sorted(interest)}")
    if not interest:
        return 0

    picked = [c for c in calls if isinstance(c, dict) and str(c.get("talkgroupNum")) in interest]
    picked.sort(key=lambda c: str(c.get("time") or ""))
    print(f"openmhz: {len(calls)} recent calls, {len(picked)} on dispatch talkgroups")

    seen_calls = _load_seen()
    for c in picked[:12]:
        call_id = str(c.get("_id") or "")
        if call_id and call_id in seen_calls:
            continue
        tg_num = str(c.get("talkgroupNum") or "")
        info = tgs.get(tg_num, {})
        tg_label = " ".join(str(x) for x in (info.get("alpha"), info.get("description")) if x).strip() or f"TG {tg_num}"

        audio_url = c.get("url") or ""
        if not audio_url:
            continue
        if audio_url.startswith("/"):
            audio_url = "https://api.openmhz.com" + audio_url

        # media*.openmhz.com serves the audio with no bot challenge.
        tmp = os.path.join(tempfile.gettempdir(), f"alx_{call_id}.m4a")
        try:
            req = urllib.request.Request(audio_url, headers={"User-Agent": "ALXWatch/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                audio = r.read()
            if len(audio) < 2000:
                continue
            with open(tmp, "wb") as f:
                f.write(audio)
        except Exception as e:  # noqa: BLE001
            print(f"openmhz: download failed {call_id}: {e}")
            continue

        try:
            segments, _info = model.transcribe(tmp, language="en", vad_filter=True, beam_size=1)
            text = " ".join(s.text.strip() for s in segments).strip()
        except Exception as e:  # noqa: BLE001
            print(f"openmhz: transcribe failed {call_id}: {e}")
            continue
        finally:
            try:
                os.remove(tmp)
            except OSError:
                pass

        if len(text) < 12:
            seen_calls.add(call_id)
            continue

        m = ADDRESS_RE.search(text)
        addr = m.group(1) if m else ""
        category = _category_for(text)
        severity = _severity_for(text, category)
        ts = _parse_time(c.get("time"))

        add_event({
            "source": "openmhz",
            "sourceLabel": "Scanner (OpenMHz)",
            "externalId": f"om:{call_id}",
            "title": (text[:220] + ("…" if len(text) > 220 else "")),
            "summary": f"Scanner dispatch audio transcript ({tg_label}). Auto-transcribed - may contain errors.",
            "address": addr,
            "occurredAt": ts,
            "active": True,
            "category": category,
            "severity": severity,
            "extra": {"callId": call_id, "talkgroup": tg_num, "talkgroupLabel": tg_label, "duration": c.get("len")},
        })
        seen_calls.add(call_id)
        n += 1
    _save_seen(seen_calls)
    print(f"openmhz: {n} transcribed events")
    return n


# ----------------------------------------------------------------------------
# PulsePoint via headless Chromium
# ----------------------------------------------------------------------------

def page_json_fetch(page, url: str):
    """Fetch JSON from inside the page context. Prefers the page's
    AwsWafIntegration (which signs requests so they pass the AWS WAF challenge)."""
    js = (
        "async (url) => {"
        "  try {"
        "    const waf = window.AwsWafIntegration;"
        "    const run = (waf && typeof waf.fetch === 'function')"
        "      ? waf.fetch(url, {method:'GET'})"
        "      : fetch(url, {credentials:'include'});"
        "    const r = await run;"
        "    if (!r.ok) { const b = await r.text(); return {__error: r.status, __body: b.slice(0, 300)}; }"
        "    const txt = await r.text();"
        "    try { return JSON.parse(txt); } catch { return {__error:'json', __body: txt.slice(0, 300)}; }"
        "  } catch(e) { return {__error: 'fetch', __body: String(e).slice(0, 200)}; }"
        "}"
    )
    return page.evaluate(js, url)


def _as_list(x):
    if isinstance(x, list):
        return x
    if isinstance(x, dict):
        for k in ("agencies", "data", "items", "results"):
            if isinstance(x.get(k), list):
                return x[k]
    return []


def fetch_pulsepoint(page) -> int:
    n = 0
    try:
        print("pulsepoint: loading web.pulsepoint.org ...")
        page.goto("https://web.pulsepoint.org/", wait_until="domcontentloaded", timeout=45000)
        # Wait for the AWS WAF challenge to resolve and the app to render.
        try:
            page.wait_for_function(
                "document.body && document.body.innerText.length > 150",
                timeout=30000,
            )
        except Exception:  # noqa: BLE001
            page.wait_for_timeout(8000)

        agency_id = os.environ.get("PULSEPOINT_AGENCY")
        if not agency_id:
            agencies = page_json_fetch(page, "https://api.pulsepoint.org/v1/webapp?resource=agencies")
            if isinstance(agencies, dict) and "__error" in agencies:
                print(f"pulsepoint: agencies unavailable ({agencies.get('__body') or agencies['__error']})")
                return 0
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
                        print(f"pulsepoint: detected agency {agency_id} "
                              f"({a.get('agencyname') or a.get('name') or a.get('description')})")
                        break
        if not agency_id:
            print("pulsepoint: no agency id; set PULSEPOINT_AGENCY manually")
            return 0

        data = page_json_fetch(
            page,
            f"https://api.pulsepoint.org/v1/webapp?resource=incidents&agencyid={agency_id}",
        )
        if isinstance(data, dict) and "__error" in data:
            print(f"pulsepoint: incidents unavailable ({data.get('__body') or data['__error']})")
            return 0

        inc = data.get("incidents", data) if isinstance(data, dict) else {}
        active = inc.get("active") or []
        recent = inc.get("recent") or []

        seen = set()
        for kind, lst in (("active", active), ("recent", recent)):
            for c in (lst or [])[:30]:
                if not isinstance(c, dict):
                    continue
                num = str(c.get("incidentNumber") or c.get("incident_number") or c.get("id") or "")
                if not num or num in seen:
                    continue
                seen.add(num)

                calltype = c.get("callType") or {}
                type_desc = (
                    calltype.get("description") or calltype.get("name")
                    or calltype.get("category") or "Incident"
                ) if isinstance(calltype, dict) else str(calltype or "Incident")
                addr = c.get("address") or c.get("fullAddress") or ""
                lat = c.get("lat")
                lon = c.get("lon") or c.get("lng")
                ts = _parse_time(c.get("receivedTime") or c.get("received_time") or c.get("updatedTime"))
                disp = c.get("determinant") or c.get("agencyIncidentCallType") or ""
                units = [u.get("id") for u in (c.get("units") or []) if isinstance(u, dict) and u.get("id")]

                title = str(type_desc)
                if addr:
                    title += f" — {addr}"
                if units:
                    title += f" [{', '.join(units[:4])}]"

                add_event({
                    "source": "pulsepoint",
                    "sourceLabel": "PulsePoint (AFD)",
                    "externalId": f"pp:{num}",
                    "title": title[:280],
                    "summary": f"Live Fire/EMS dispatch: {type_desc}{(' — ' + str(disp)) if disp else ''}.",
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


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------

def main():
    from playwright.sync_api import sync_playwright
    from faster_whisper import WhisperModel

    t0 = time.time()
    model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")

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

        # OpenMHz is the reliable, high-value half - do it first.
        try:
            fetch_openmhz(page, model)
            post_events()
        except Exception as e:  # noqa: BLE001
            print(f"openmhz: fatal error: {e}")

        # PulsePoint is best-effort (WAF + possible backend availability).
        try:
            fetch_pulsepoint(page)
            post_events()
        except Exception as e:  # noqa: BLE001
            print(f"pulsepoint: fatal error: {e}")

        browser.close()

    print(f"bot finished in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
