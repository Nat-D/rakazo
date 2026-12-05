import { forkFocusBoardEnabled } from "../fork-switch.js";

export const HUB_OBSERVER_URL_ENV = "HUB_OBSERVER_URL";
export const HUB_OBSERVER_TOKEN_ENV = "HUB_OBSERVER_TOKEN";
export const HUB_OBSERVER_WEBHOOK_SECRET_ENV = "HUB_OBSERVER_WEBHOOK_SECRET";
/** Every observer token starts with this, so an agent token (which can write) is never used. */
export const HUB_OBSERVER_TOKEN_PREFIX = "hubobs_";

export type HubObserverConfig = {
  /** The hub's origin, the only host the client ever calls. */
  origin: string;
  token: string;
  /** Push is on only with a secret; without one the poll alone keeps the cache. */
  webhookSecret: string | null;
};

export type HubObserverConfigResult =
  | { enabled: true; config: HubObserverConfig }
  | { enabled: false; problem: string | null };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Hub status ingest (docs/plans/focus-board.md, part 3) is on only with the Focus board on and the
 * hub's URL and observer token set. A problem names the variable, never its value, so it can be
 * logged. The URL's host is the one egress the client allows: a tailnet name is allowed because
 * the operator configured it, not because of where it resolves.
 */
export function readHubObserverConfig(
  env: Readonly<Record<string, string | undefined>>,
): HubObserverConfigResult {
  if (!forkFocusBoardEnabled(env)) return { enabled: false, problem: null };
  const rawUrl = env[HUB_OBSERVER_URL_ENV]?.trim();
  const token = env[HUB_OBSERVER_TOKEN_ENV]?.trim();
  if (!rawUrl || !token) return { enabled: false, problem: null };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { enabled: false, problem: `${HUB_OBSERVER_URL_ENV} is not a URL` };
  }
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure) return { enabled: false, problem: `${HUB_OBSERVER_URL_ENV} must use https` };
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    return {
      enabled: false,
      problem: `${HUB_OBSERVER_URL_ENV} must be an origin only, with no path, query or credentials`,
    };
  if (!token.startsWith(HUB_OBSERVER_TOKEN_PREFIX) || token.length < 24 || /\s/.test(token))
    return { enabled: false, problem: `${HUB_OBSERVER_TOKEN_ENV} is not an observer token` };
  const webhookSecret = env[HUB_OBSERVER_WEBHOOK_SECRET_ENV]?.trim() || null;
  if (webhookSecret !== null && webhookSecret.length < 32)
    return {
      enabled: false,
      problem: `${HUB_OBSERVER_WEBHOOK_SECRET_ENV} must be at least 32 characters`,
    };
  return { enabled: true, config: { origin: url.origin, token, webhookSecret } };
}
