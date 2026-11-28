// ALX Watch - configuration constants

// Alexandria, VA bounding box (roughly the city limits + a small margin so
// incidents on the border roads - 395/95/495 approaches - are not missed).
export const BBOX = {
  minLat: 38.78,
  maxLat: 38.85,
  minLon: -77.15,
  maxLon: -77.03,
};

// Expanded box used for "nearby" filters (helicopters approaching, cameras, etc.)
export const BBOX_WIDE = {
  minLat: 38.72,
  maxLat: 38.91,
  minLon: -77.25,
  maxLon: -76.95,
};

export const CENTER = { lat: 38.805, lon: -77.047 };

// NWS forecast zone for the City of Alexandria (verified: VAZ054)
export const NWS_ZONE = "VAZ054";

// Local news feeds. Add more here freely.
export const RSS_FEEDS: { id: string; label: string; url: string }[] = [
  { id: "alxnow", label: "ALXnow", url: "https://www.alxnow.com/feed/" },
  { id: "alextimes", label: "Alexandria Times", url: "https://alextimes.com/feed/" },
  { id: "zebra", label: "The Zebra", url: "https://thezebra.org/feed/" },
];

// VDOT 511 / Iteris ATIS GeoJSON feeds (keyless, verified).
export const VA511_FEEDS: { id: string; label: string; url: string }[] = [
  { id: "major", label: "Major Incidents", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/incidentUnfiltered/major_incidents.geojson" },
  { id: "minor", label: "Minor Incidents", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/incidentUnfiltered/minor_incidents.geojson" },
  { id: "security", label: "Security Incidents", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/incidentUnfiltered/security_incidents.geojson" },
  { id: "wxclosure", label: "Weather Closures", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/incidentUnfiltered/weather_closures.geojson" },
  { id: "wxother", label: "Weather Events", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/incidentUnfiltered/weather_other.geojson" },
  { id: "wazeacc", label: "Waze Crashes", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/waze/icons.waze_accident.geojson" },
  { id: "wazehaz", label: "Waze Hazards", url: "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/waze/icons.waze_hazard.geojson" },
];

export const VDOT_CAMERAS_URL =
  "https://data.511-atis-ttrip-prod.iteriscloud.com/datasets/cameras/icons.cameras.geojson";

// ADS-B (adsb.lol) - free community aggregator.
export const ADSB_URL =
  "https://api.adsb.lol/v2/ladd?lat=38.805&lon=-77.047&radius=30";

// How long an event stays "active" after its last sighting, per source (seconds).
// If a source stops reporting, events fade to inactive automatically and come
// back if the source reports them again.
export const ACTIVE_TTL: Record<string, number> = {
  va511: 25 * 60,
  nws: 30 * 60,
  adsb: 20 * 60,
  community: 3 * 3600,
  pulsepoint: 30 * 60,
  openmhz: 30 * 60,
  rss: 14 * 3600,
};

export const HISTORY_DAYS = 14;

// Keep events at least this recent on the live map/list by default
export const DEFAULT_WINDOW_SECONDS = 24 * 3600;
