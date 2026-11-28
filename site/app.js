/* ALX Watch - frontend app */
"use strict";

// ------------------------------------------------------------------ config

// API base URL. Points at the Cloudflare Worker that serves /api/*.
// - Leave "" when the site is served by the same origin as the worker.
// - Or set it to your workers.dev URL, e.g. "https://alx-watch.YOURSUB.workers.dev"
// - Or override at runtime:  https://yoursite.pages.dev/?api=https://...
// API base URL. The site is served from the same origin as the Worker, so the
// default is relative. Set this to an absolute URL only if you host the site
// separately from the API (or pass ?api=... on the URL).
const DEFAULT_API = "";
const API_BASE = new URLSearchParams(location.search).get("api") ?? DEFAULT_API;

const ALEXANDRIA = [38.805, -77.047];
const SEV_WEIGHT = { critical: 1.25, high: 0.95, moderate: 0.65, low: 0.4, info: 0.25 };
const CAT_ICON = {
  fire: "🚒", medical: "🚑", police: "🚓", traffic: "🚗",
  weather: "🌦️", news: "📰", air: "🚁", community: "📣", other: "📍",
};
const CAT_LABEL = {
  fire: "Fire/EMS", medical: "Medical", police: "Police", traffic: "Traffic",
  weather: "Weather", news: "News", air: "Air", community: "Neighbor", other: "Other",
};
const SRC_LABEL = {
  va511: "VDOT 511", nws: "NWS", adsb: "ADS-B", community: "Neighbor",
  pulsepoint: "PulsePoint", openmhz: "Scanner", "rss:alxnow": "ALXnow",
  "rss:alextimes": "Alexandria Times", "rss:zebra": "The Zebra",
};

// ------------------------------------------------------------------ state

const state = {
  events: [],
  sources: {},
  categories: new Set(["all"]),
  minAge: 1800,
  search: "",
  expanded: new Set(),
  bannerDismissed: new Set(),
  heatLayer: null,
  markers: new Map(),
  lastDataAt: 0,
  pollTimer: null,
};

// ------------------------------------------------------------------ map

const map = L.map("map", {
  center: ALEXANDRIA,
  zoom: 13,
  zoomControl: false,
  attributionControl: false,
});
L.control.zoom({ position: "bottomleft" }).addTo(map);

L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
  maxZoom: 19,
  subdomains: "abcd",
}).addTo(map);

const pulseIcon = L.divIcon({ className: "", html: '<div class="pulse-marker"></div>', iconSize: [16, 16] });
const pulseIconHigh = L.divIcon({ className: "", html: '<div class="pulse-marker high"></div>', iconSize: [16, 16] });

function weightFor(ev, now) {
  const ageH = Math.max(0, (now - ev.lastSeen) / 3600);
  const decay = Math.exp(-ageH / 2.5); // older events fade on the heatmap
  const activeBoost = ev.active ? 1 : 0.35;
  return (SEV_WEIGHT[ev.severity] ?? 0.25) * decay * activeBoost;
}

function rebuildMap() {
  const now = Date.now() / 1000;

  if (state.heatLayer) {
    map.removeLayer(state.heatLayer);
    state.heatLayer = null;
  }
  const points = state.events
    .filter((e) => typeof e.lat === "number" && typeof e.lon === "number")
    .map((e) => [e.lat, e.lon, weightFor(e, now)]);
  if (points.length) {
    state.heatLayer = L.heatLayer(points, {
      radius: 26,
      blur: 20,
      maxZoom: 15,
      minOpacity: 0.25,
      gradient: {
        0.15: "#3a86ff",
        0.35: "#39c5cf",
        0.55: "#ffd60a",
        0.75: "#ff9f0a",
        0.95: "#ff3b30",
      },
    }).addTo(map);
  }

  // pulsing markers for active critical/high
  for (const [id, m] of state.markers) m.remove();
  state.markers.clear();
  for (const e of state.events) {
    if (!e.active || (e.severity !== "critical" && e.severity !== "high")) continue;
    if (typeof e.lat !== "number") continue;
    const icon = e.severity === "critical" ? pulseIcon : pulseIconHigh;
    const m = L.marker([e.lat, e.lon], { icon, title: e.title });
    m.bindPopup(() => popupContent(e));
    m.addTo(map);
    state.markers.set(e.id, m);
  }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function popupContent(e) {
  const el = document.createElement("div");
  el.innerHTML = `
    <p style="font-weight:700;font-size:14px">${CAT_ICON[e.category] ?? "📍"} ${esc(e.title)}</p>
    <p style="font-size:12px;color:#9fb4d8">${esc(e.address || "")}</p>
    <p style="font-size:11px;color:#8b95a7">${esc(CAT_LABEL[e.category] || e.category)} · ${esc(SRC_LABEL[e.source] || e.sourceLabel)} · ${relTime(e.lastSeen)}</p>
    ${e.summary ? `<p style="font-size:12px;max-height:90px;overflow:auto">${esc(e.summary)}</p>` : ""}
    <div class="cam-strip" data-cams="loading"></div>
  `;
  const camBox = el.querySelector('[data-cams="loading"]');
  loadCameras(e, camBox);
  return el;
}

async function loadCameras(e, box) {
  if (typeof e.lat !== "number") {
    box.remove();
    return;
  }
  try {
    const r = await fetch(`${API_BASE}/api/cameras?lat=${e.lat}&lon=${e.lon}&n=3`);
    const j = await r.json();
    if (!j.cameras?.length) {
      box.remove();
      return;
    }
    box.innerHTML = j.cameras
      .map(
        (c) =>
          `<a href="${esc(c.image_url || "#")}" target="_blank" rel="noopener" title="${esc(c.description || c.name)}">
             <span style="position:absolute;inset:0;background-image:url('${esc(c.image_url)}')"></span>
             <span class="cam-label">📷 ${esc(c.route || c.description || c.name)} · ${esc(c.distanceKm)}km</span>
           </a>`
      )
      .join("");
  } catch {
    box.remove();
  }
}

// ------------------------------------------------------------------ list

function relTime(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function eventEl(e) {
  const el = document.createElement("div");
  el.className = `event sev-${e.severity}${e.active ? "" : " inactive"}`;
  el.dataset.id = e.id;
  if (state.expanded.has(e.id)) el.classList.add("expanded");

  const badge = e.severity !== "info" && e.severity !== "low"
    ? `<span class="event-badge sev-${e.severity}">${esc(e.severity.toUpperCase())}</span>` : "";
  const srcLabel = SRC_LABEL[e.source] || e.sourceLabel || e.source;

  el.innerHTML = `
    <div class="event-icon">${CAT_ICON[e.category] ?? "📍"}</div>
    <div class="event-body">
      <div class="event-title">${esc(e.title)}</div>
      <div class="event-meta">
        <span class="event-badge src">${esc(srcLabel)}</span>
        <span>${relTime(e.occurredAt ?? e.lastSeen)}</span>
        ${badge}
        ${e.address ? `<span class="event-loc">${esc(e.address)}</span>` : ""}
      </div>
      <div class="event-summary">
        ${e.summary ? `<p>${esc(e.summary)}</p>` : ""}
        ${e.url ? `<a class="event-link" href="${esc(e.url)}" target="_blank" rel="noopener">Source ↗</a>` : ""}
        ${typeof e.lat === "number" ? `<button class="event-link btn-map" style="background:none;border:none;cursor:pointer;margin-left:8px">📍 Map</button>` : ""}
      </div>
    </div>
  `;

  el.addEventListener("click", (ev) => {
    const mapBtn = ev.target.closest(".btn-map");
    if (mapBtn) {
      map.setView([e.lat, e.lon], 15);
      return;
    }
    const link = ev.target.closest("a");
    if (link) return;
    if (state.expanded.has(e.id)) state.expanded.delete(e.id);
    else state.expanded.add(e.id);
    el.classList.toggle("expanded", state.expanded.has(e.id));
  });
  return el;
}

function visibleEvents() {
  const now = Date.now() / 1000;
  const q = state.search.trim().toLowerCase();
  return state.events.filter((e) => {
    if (!state.categories.has("all") && !state.categories.has(e.category)) return false;
    if (now - e.lastSeen > state.minAge) return false;
    if (q) {
      const hay = `${e.title} ${e.summary} ${e.address}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderList() {
  const list = document.getElementById("event-list");
  const events = visibleEvents();
  list.innerHTML = "";
  document.getElementById("empty-state").classList.toggle("hidden", events.length > 0);
  for (const e of events) list.appendChild(eventEl(e));
}

// ------------------------------------------------------------------ banner

function renderBanner() {
  const now = Date.now() / 1000;
  const critical = state.events.filter(
    (e) =>
      e.active &&
      now - e.lastSeen <= state.minAge &&
      (e.severity === "critical" || (e.severity === "high" && e.category === "fire"))
  );
  const banner = document.getElementById("critical-banner");
  const listEl = document.getElementById("critical-list");
  const fresh = critical.filter((e) => !state.bannerDismissed.has(e.id));
  if (fresh.length === 0) {
    banner.classList.add("hidden");
    document.getElementById("layout").classList.remove("has-banner");
    listEl.innerHTML = "";
    return;
  }
  listEl.innerHTML = fresh
    .slice(0, 4)
    .map((e) => `<a href="#" data-id="${esc(e.id)}">${CAT_ICON[e.category]} ${esc(e.title)}${e.address ? ` — ${esc(e.address)}` : ""}</a>`)
    .join('<span class="sep">•</span>');
  banner.classList.remove("hidden");
  document.getElementById("layout").classList.add("has-banner");
  if (state.heatLayer) map.invalidateSize();

  listEl.querySelectorAll("a").forEach((a) => {
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      const e = state.events.find((x) => x.id === a.dataset.id);
      if (!e) return;
      state.bannerDismissed.add(e.id);
      state.categories = new Set(["all"]);
      document.querySelectorAll("#category-chips .chip").forEach((c) =>
        c.classList.toggle("active", c.dataset.cat === "all")
      );
      state.minAge = 86400;
      document.querySelectorAll("#time-chips .chip").forEach((c) =>
        c.classList.toggle("active", Number(c.dataset.min) === 86400)
      );
      state.expanded.add(e.id);
      refresh();
      if (typeof e.lat === "number") map.setView([e.lat, e.lon], 15);
      document.getElementById("event-list").scrollTop = 0;
    });
  });
}

// ------------------------------------------------------------------ data

async function refresh() {
  const since = Math.floor(Date.now() / 1000) - Math.max(state.minAge, 3600);
  const cats = state.categories.has("all") ? "" : [...state.categories].join(",");
  const url = `${API_BASE}/api/events?since=${since}&limit=300${cats ? `&categories=${cats}` : ""}`;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    state.events = j.events ?? [];
    state.sources = j.sources ?? {};
    state.lastDataAt = Date.now() / 1000;
    setLive(true);
    rebuildMap();
    renderList();
    renderBanner();
    renderLastUpdate();
  } catch (err) {
    setLive(false);
    console.warn("refresh failed", err);
  }
}

function setLive(on) {
  document.getElementById("live-dot").className = `live-dot ${on ? "on" : "off"}`;
}

function renderLastUpdate() {
  const el = document.getElementById("last-update");
  const srcs = Object.entries(state.sources);
  const stale = srcs.filter(([, ts]) => Date.now() / 1000 - ts > 900);
  let txt = state.lastDataAt ? `updated ${relTime(state.lastDataAt)}` : "";
  if (stale.length > 0) txt += ` · ${stale.length} source${stale.length > 1 ? "s" : ""} stale`;
  el.textContent = txt;
}

// ------------------------------------------------------------------ UI wiring

document.querySelectorAll("#category-chips .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    const cat = chip.dataset.cat;
    if (cat === "all") {
      state.categories = new Set(["all"]);
      document.querySelectorAll("#category-chips .chip").forEach((c) =>
        c.classList.toggle("active", c === chip)
      );
    } else {
      state.categories.delete("all");
      document.querySelector('#category-chips .chip[data-cat="all"]').classList.remove("active");
      if (state.categories.has(cat)) {
        state.categories.delete(cat);
        chip.classList.remove("active");
      } else {
        state.categories.add(cat);
        chip.classList.add("active");
      }
      if (state.categories.size === 0) {
        state.categories = new Set(["all"]);
        document.querySelector('#category-chips .chip[data-cat="all"]').classList.add("active");
      }
    }
    refresh();
  });
});

document.querySelectorAll("#time-chips .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    state.minAge = Number(chip.dataset.min);
    document.querySelectorAll("#time-chips .chip").forEach((c) =>
      c.classList.toggle("active", c === chip)
    );
    refresh();
  });
});

let searchTimer = null;
document.getElementById("search").addEventListener("input", (ev) => {
  state.search = ev.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderList, 200);
});

document.getElementById("critical-close").addEventListener("click", () => {
  for (const e of state.events) state.bannerDismissed.add(e.id);
  renderBanner();
});

// ---- report modal
const modal = document.getElementById("report-modal");
document.getElementById("report-btn").addEventListener("click", () => {
  modal.classList.remove("hidden");
  document.getElementById("report-text").focus();
});
document.getElementById("report-cancel").addEventListener("click", () => modal.classList.add("hidden"));
modal.addEventListener("click", (ev) => {
  if (ev.target === modal) modal.classList.add("hidden");
});

document.getElementById("report-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const status = document.getElementById("report-status");
  const text = document.getElementById("report-text").value.trim();
  const loc = document.getElementById("report-loc").value.trim();
  const full = loc ? `${text} (near ${loc})` : text;
  status.style.color = "var(--text-dim)";
  status.textContent = "Posting…";
  try {
    const r = await fetch(`${API_BASE}/api/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: full, website: "" }),
    });
    const j = await r.json();
    if (j.ok) {
      status.style.color = "var(--green)";
      status.textContent = "Posted - thanks for helping your neighbors!";
      document.getElementById("report-text").value = "";
      document.getElementById("report-loc").value = "";
      setTimeout(() => modal.classList.add("hidden"), 900);
      setTimeout(refresh, 300);
    } else {
      status.style.color = "var(--red)";
      status.textContent = j.error === "rate limited" ? "Too many reports from this connection - try again later." : "Could not post. Try again.";
    }
  } catch {
    status.style.color = "var(--red)";
    status.textContent = "Network error - could not post.";
  }
});

// ------------------------------------------------------------------ boot

refresh();
setInterval(refresh, 30000);
setInterval(renderList, 10000); // keep relative times fresh
