import type { HubObserverTask } from "@rakazo/contracts/fork";
import {
  HUB_OBSERVER_MAX_FEED_LIMIT,
  HUB_OBSERVER_MAX_IDS,
  HUB_TASK_ID_PATTERN,
  HubObserverBatchSchema,
  HubObserverFeedSchema,
  HubObserverTaskSchema,
} from "@rakazo/contracts/fork";
import {
  cancelResponseBody,
  deadlineSignal,
  parseRetryAfter,
  readBoundedJsonResponse,
} from "@rakazo/core";
import type { HubObserverConfig } from "@rakazo/core/fork";

/**
 * A read-only client for the hub's observer API (docs/plans/focus-board.md, "3. Hub status
 * ingest"). It calls one configured origin and nothing else: no redirect is followed, and the
 * token goes only in the `Authorization` header. No error message or log carries the token.
 */

export const HUB_OBSERVER_PATH = "/api/observer/tasks";
/** The hub's bucket: 5 calls, one more every 45 s, shared by batch reads and the feed. */
export const HUB_OBSERVER_BUCKET = { capacity: 5, refillMs: 45_000 } as const;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type HubObserverErrorKind =
  | "bad_request"
  | "unauthorized"
  | "cursor_reset"
  | "rate_limited"
  | "timeout"
  | "unavailable"
  | "invalid_response";

export class HubObserverError extends Error {
  constructor(
    readonly kind: HubObserverErrorKind,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Hub observer request failed: ${kind}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "HubObserverError";
  }
}

export type HubFeedPage = { tasks: HubObserverTask[]; cursor: string; more: boolean };

export type HubObserverClient = {
  /**
   * H2: the tasks in request order. An id the hub does not know, or that is out of scope, comes
   * back `unknown`. `credited` marks a read right after a push the hub accepted, which the hub
   * does not charge for, so it takes no local token either.
   */
  readTasks(ids: readonly string[], options?: { credited?: boolean }): Promise<HubObserverTask[]>;
  /**
   * H3: tasks changed after `cursor` (null starts from the beginning), ordered by `changeSeq`.
   * A follow-up page, with the cursor the last page returned while it said `more`, is free.
   */
  readFeed(
    cursor: string | null,
    options?: { limit?: number; followUp?: boolean },
  ): Promise<HubFeedPage>;
  /** When the hub's last 429 lets the next call through; null when not waiting. */
  blockedUntil(): Date | null;
  /** Calls the local bucket allows now without a 429; none while the hub asked to wait. */
  availableTokens(): number;
};

export function createHubObserverClient(
  config: HubObserverConfig,
  options: { fetch?: typeof globalThis.fetch; now?: () => number; timeoutMs?: number } = {},
): HubObserverClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoint = new URL(HUB_OBSERVER_PATH, config.origin);
  if (endpoint.origin !== config.origin) throw new Error("Hub observer URL must be an origin");

  // A local copy of the hub's bucket, so Rakazo spends its own budget instead of finding the
  // limit by a 429. The hub's answer still wins: a 429 waits for its Retry-After.
  let tokens: number = HUB_OBSERVER_BUCKET.capacity;
  let refilledAt = now();
  let blockedUntil = 0;
  const refill = (at: number) => {
    const earned = Math.floor((at - refilledAt) / HUB_OBSERVER_BUCKET.refillMs);
    if (earned <= 0) return;
    tokens = Math.min(HUB_OBSERVER_BUCKET.capacity, tokens + earned);
    refilledAt =
      tokens === HUB_OBSERVER_BUCKET.capacity
        ? at
        : refilledAt + earned * HUB_OBSERVER_BUCKET.refillMs;
  };
  const takeToken = () => {
    const at = now();
    if (at < blockedUntil) throw new HubObserverError("rate_limited", null, blockedUntil - at);
    refill(at);
    if (tokens < 1)
      throw new HubObserverError(
        "rate_limited",
        null,
        refilledAt + HUB_OBSERVER_BUCKET.refillMs - at,
      );
    tokens -= 1;
  };
  const checkBlocked = () => {
    const at = now();
    if (at < blockedUntil) throw new HubObserverError("rate_limited", null, blockedUntil - at);
  };

  async function get(params: URLSearchParams): Promise<unknown> {
    const url = new URL(endpoint);
    url.search = params.toString();
    const signal = deadlineSignal(timeoutMs);
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${config.token}`, accept: "application/json" },
        redirect: "error",
        signal,
      });
    } catch {
      // The cause is dropped on purpose: nothing about the request reaches a log.
      throw new HubObserverError(signal.aborted ? "timeout" : "unavailable");
    }
    if (response.status === 429) {
      cancelResponseBody(response);
      const wait =
        parseRetryAfter(response.headers.get("retry-after"), now()) ?? HUB_OBSERVER_BUCKET.refillMs;
      blockedUntil = now() + wait;
      tokens = 0;
      refilledAt = blockedUntil - HUB_OBSERVER_BUCKET.refillMs;
      throw new HubObserverError("rate_limited", 429, wait);
    }
    if (response.status === 410) {
      cancelResponseBody(response);
      throw new HubObserverError("cursor_reset", 410);
    }
    if (!response.ok) {
      cancelResponseBody(response);
      const kind =
        response.status === 400
          ? "bad_request"
          : response.status === 401 || response.status === 403
            ? "unauthorized"
            : "unavailable";
      throw new HubObserverError(kind, response.status);
    }
    try {
      return await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES, signal);
    } catch {
      throw new HubObserverError(signal.aborted ? "timeout" : "invalid_response", response.status);
    }
  }

  return {
    async readTasks(ids, readOptions = {}) {
      const unique = [...new Set(ids)];
      if (unique.length === 0 || unique.length > HUB_OBSERVER_MAX_IDS)
        throw new RangeError(`A batch read takes 1 to ${HUB_OBSERVER_MAX_IDS} ids`);
      if (!unique.every((id) => HUB_TASK_ID_PATTERN.test(id)))
        throw new RangeError("Hub task ids are T- and digits");
      if (readOptions.credited) checkBlocked();
      else takeToken();
      const parsed = HubObserverBatchSchema.safeParse(
        await get(new URLSearchParams({ ids: unique.join(",") })),
      );
      if (!parsed.success) throw new HubObserverError("invalid_response");
      const byId = new Map(parsed.data.tasks.map((task) => [task.id, task]));
      return unique.map((id) => byId.get(id) ?? unknownTask(id));
    },

    async readFeed(cursor, feedOptions = {}) {
      const limit = Math.min(
        Math.max(Math.trunc(feedOptions.limit ?? HUB_OBSERVER_MAX_FEED_LIMIT), 1),
        HUB_OBSERVER_MAX_FEED_LIMIT,
      );
      if (feedOptions.followUp && cursor) checkBlocked();
      else takeToken();
      const parsed = HubObserverFeedSchema.safeParse(
        await get(new URLSearchParams({ changed_since: cursor ?? "start", limit: String(limit) })),
      );
      if (!parsed.success) throw new HubObserverError("invalid_response");
      return parsed.data;
    },

    blockedUntil() {
      return blockedUntil > now() ? new Date(blockedUntil) : null;
    },

    availableTokens() {
      const at = now();
      if (at < blockedUntil) return 0;
      refill(at);
      return tokens;
    },
  };
}

/** A task the hub did not return: unknown, as the hub itself answers for one out of scope. */
export function unknownTask(id: string): HubObserverTask {
  return HubObserverTaskSchema.parse({ id, state: "unknown" });
}
