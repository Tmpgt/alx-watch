// Optional push notifications via ntfy.sh (free, no account needed).
// Set the NTFY_TOPIC secret to something unguessable, e.g. "alxwatch-8f3k2m".
// Then install the ntfy app and subscribe to that topic.

export interface EnvLike {
  NTFY_TOPIC?: string;
  SITE_URL?: string;
}

export async function notifyCritical(
  env: EnvLike,
  ev: { id: string; title: string; severity: string; address?: string; category: string }
): Promise<void> {
  const topic = env.NTFY_TOPIC;
  if (!topic) return;

  const site = env.SITE_URL || "https://alx-watch.pages.dev";
  const body = [ev.title, ev.address, ev.category, ev.severity]
    .filter(Boolean)
    .join(" · ");

  try {
    await fetch(`https://ntfy.sh/${topic}`, {
      method: "POST",
      body,
      headers: {
        Title: `ALX Watch: ${ev.severity.toUpperCase()} - ${ev.title}`.slice(0, 120),
        Click: `${site}#event-${encodeURIComponent(ev.id)}`,
        Tags: "warning",
        Priority: ev.severity === "critical" ? "5" : "4",
      },
    });
  } catch {
    // notifications are best-effort
  }
}
