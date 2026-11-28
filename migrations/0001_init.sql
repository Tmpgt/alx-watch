-- ALX Watch - initial schema

CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,          -- "source:external_id"
  source      TEXT NOT NULL,             -- va511 | nws | rss:<feed> | adsb | community | pulsepoint | openmhz
  source_label TEXT NOT NULL,            -- human readable, e.g. "VDOT 511"
  category    TEXT NOT NULL,             -- fire | medical | police | traffic | weather | news | air | community | other
  severity    TEXT NOT NULL,             -- info | low | moderate | high | critical
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  address     TEXT NOT NULL DEFAULT '',
  lat         REAL,
  lon         REAL,
  url         TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL,          -- unix seconds (best known event time)
  first_seen  INTEGER NOT NULL,          -- unix seconds
  last_seen   INTEGER NOT NULL,          -- unix seconds
  active      INTEGER NOT NULL DEFAULT 1,
  extra       TEXT NOT NULL DEFAULT '{}' -- json blob (route, priority, talkgroup, callsign, ...)
);

CREATE INDEX IF NOT EXISTS idx_events_seen  ON events(last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_events_active ON events(active);
CREATE INDEX IF NOT EXISTS idx_events_cat    ON events(category);
CREATE INDEX IF NOT EXISTS idx_events_sev    ON events(severity);

CREATE TABLE IF NOT EXISTS cameras (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  route       TEXT NOT NULL DEFAULT '',
  direction   TEXT NOT NULL DEFAULT '',
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  image_url   TEXT NOT NULL DEFAULT '',
  jurisdiction TEXT NOT NULL DEFAULT '',
  updated     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cameras_ll ON cameras(lat, lon);

CREATE TABLE IF NOT EXISTS meta (
  key     TEXT PRIMARY KEY,
  value   TEXT,
  updated INTEGER NOT NULL
);
