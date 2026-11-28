// Category + severity classification from text. Pure heuristics - easy to tune.

export type Category =
  | "fire"
  | "medical"
  | "police"
  | "traffic"
  | "weather"
  | "news"
  | "air"
  | "community"
  | "other";

export type Severity = "info" | "low" | "moderate" | "high" | "critical";

export const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
};

const CRITICAL_PATTERNS: [RegExp, Category][] = [
  [/active shooter/i, "police"],
  [/shots fired/i, "police"],
  [/mass casualty/i, "medical"],
  [/working fire/i, "fire"],
  [/2nd alarm|second alarm|3rd alarm|third alarm|multiple alarms/i, "fire"],
  [/mayday|firefighter down/i, "fire"],
  [/hazmat|hazardous material/i, "fire"],
  [/major gas leak/i, "fire"],
  [/explosion/i, "fire"],
  [/entrapment/i, "fire"],
  [/water rescue|drowning|person in the water/i, "fire"],
  [/structure fire/i, "fire"],
  [/tornado warning/i, "weather"],
  [/flash flood emergency/i, "weather"],
  [/extreme fire danger/i, "weather"],
  [/evacuat(e|ion)/i, "weather"],
  [/derailment/i, "traffic"],
  [/barricade|hostage|swat/i, "police"],
  [/officer involved shooting/i, "police"],
];

const HIGH_PATTERNS: [RegExp, Category][] = [
  [/house fire|home fire|apartment fire|townhouse fire|building fire/i, "fire"],
  [/vehicle fire|car fire|truck fire|bus fire/i, "fire"],
  [/brush fire|woods fire|dumpster fire/i, "fire"],
  [/fire\b|smoke|flames|burning/i, "fire"],
  [/cardiac arrest|cpr in progress|not breathing/i, "medical"],
  [/unconscious|unresponsive/i, "medical"],
  [/overdose|narcan/i, "medical"],
  [/shooting|shot\b|gunshot|gunfire/i, "police"],
  [/stabbing|stabbed|knife/i, "police"],
  [/robbery|burglary|carjacking|hijack/i, "police"],
  [/pursuit|fleeing/i, "police"],
  [/crash with injur|accident with injur|pedestrian struck|pedestrian hit|cyclist struck/i, "traffic"],
  [/multi[- ]vehicle crash|fatal crash/i, "traffic"],
  [/severe thunderstorm warning/i, "weather"],
  [/flash flood warning/i, "weather"],
  [/winter storm warning/i, "weather"],
  [/hurricane warning/i, "weather"],
];

const MODERATE_PATTERNS: [RegExp, Category][] = [
  [/medical emergency|ems|ambulance|medic|rescue squad/i, "medical"],
  [/seizure|stroke|chest pain|difficulty breathing/i, "medical"],
  [/assault|suspect|arrest|weapon|threat/i, "police"],
  [/crash|accident|collision|overturned|jackknife/i, "traffic"],
  [/road closed|road closure|all lanes blocked/i, "traffic"],
  [/disabled vehicle|stalled vehicle/i, "traffic"],
  [/severe weather|storm warning|flood warning/i, "weather"],
  [/tornado watch/i, "weather"],
];

const LOW_PATTERNS: [RegExp, Category][] = [
  [/delays|detour|congestion|slow traffic|backed up/i, "traffic"],
  [/shoulder closed|lane closed|single lane/i, "traffic"],
  [/road work|construction|paving/i, "traffic"],
  [/wind advisory|heat advisory|flood advisory|storm advisory/i, "weather"],
  [/coastal flood/i, "weather"],
];

export interface Classified {
  category: Category;
  severity: Severity;
}

/**
 * @param text       free text (title + summary)
 * @param hint       optional preferred category (source-driven)
 * @param hintSev    optional severity override (e.g. NWS severity field)
 */
export function classify(
  text: string,
  hint?: Category,
  hintSev?: Severity
): Classified {
  let category: Category = hint ?? "other";
  let severity: Severity = hintSev ?? "info";

  const t = text || "";

  for (const [re, cat] of CRITICAL_PATTERNS) {
    if (re.test(t)) {
      if (severity !== "critical" || !hintSev) {
        category = cat;
        severity = "critical";
      }
      break;
    }
  }

  if (severity === "info") {
    outer: for (const [re, cat] of HIGH_PATTERNS) {
      if (re.test(t)) {
        if (!hint || hint === "other") category = cat;
        severity = "high";
        break outer;
      }
    }
  }

  if (severity === "info") {
    outer: for (const [re, cat] of MODERATE_PATTERNS) {
      if (re.test(t)) {
        if (!hint || hint === "other") category = cat;
        severity = "moderate";
        break outer;
      }
    }
  }

  if (severity === "info") {
    outer: for (const [re, cat] of LOW_PATTERNS) {
      if (re.test(t)) {
        if (!hint || hint === "other") category = cat;
        severity = "low";
        break outer;
      }
    }
  }

  if (category === "other") {
    // last resort category from any matched pattern
    for (const [re, cat] of [...CRITICAL_PATTERNS, ...HIGH_PATTERNS, ...MODERATE_PATTERNS, ...LOW_PATTERNS]) {
      if (re.test(t)) {
        category = cat;
        break;
      }
    }
  }

  return { category, severity };
}

export function maxSeverity(a: Severity, b: Severity): Severity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}
