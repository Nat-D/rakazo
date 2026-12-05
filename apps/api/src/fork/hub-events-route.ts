import type { JobPublisher } from "@rakazo/adapter-kit";
import type { HubPushReader } from "@rakazo/adapters/fork";
import { createForkHubPushReader } from "@rakazo/adapters/fork";
import { HubTaskChangedEventSchema } from "@rakazo/contracts/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import {
  hasValidWebhookSignature,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
} from "../webhooks/webhook-signature.js";

/**
 * The hub's push (H4), docs/plans/focus-board.md "3. Hub status ingest". It is served by the
 * app's own listener only: it is not an inbound delivery route, so the public inbound listener
 * answers it with a 404, and no public ingress is needed. A push only signals: the task is read
 * again from the hub, and nothing here starts a run. A status change only moves the affected
 * bots' nudge checks (part 4), whose own gates decide later whether to nudge.
 */
export const HUB_EVENTS_PATH = "/api/v1/integrations/hub/events";
export const HUB_EVENT_MAX_BODY_BYTES = 16 * 1024;
/** Delivery ids are remembered past the signature window, so a replay inside it is a duplicate. */
const SEEN_TTL_MS = 2 * WEBHOOK_SIGNATURE_TOLERANCE_SECONDS * 1000;
const MAX_SEEN = 10_000;

type Env = Readonly<Record<string, string | undefined>>;
type Deps = {
  prisma: PrismaClient;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  /** Used only to move nudge checks; see `createForkHubPushReader`. */
  jobs?: Pick<JobPublisher, "enqueue">;
};

function seenDeliveries(now: () => number) {
  const seen = new Map<string, number>();
  return {
    has(id: string) {
      const at = now();
      for (const [oldest, expires] of seen) {
        if (expires > at && seen.size <= MAX_SEEN) break;
        seen.delete(oldest);
      }
      return seen.has(id);
    },
    add(id: string) {
      seen.set(id, now() + SEEN_TTL_MS);
    },
    delete(id: string) {
      seen.delete(id);
    },
  };
}

/**
 * The route, mounted only when the Focus board is on and the hub observer is configured with a
 * webhook secret. Otherwise the returned app is empty and the path is not served at all.
 */
export function forkHubEventRoutes(
  deps: Deps,
  env: Env = process.env,
  options: { now?: () => number; reader?: HubPushReader } = {},
): Hono {
  const app = new Hono();
  const push = createForkHubPushReader(deps, env);
  if (!push) return app;
  const reader = options.reader ?? push.reader;
  const now = options.now ?? Date.now;
  const seen = seenDeliveries(now);

  app.post(HUB_EVENTS_PATH, async (c) => {
    const bytes = await readBoundedBytes(c.req.raw, HUB_EVENT_MAX_BODY_BYTES, undefined, {
      preallocateFromContentLength: false,
    });
    if (bytes === null) return c.json({ error: "Payload too large" }, 413);
    const id = c.req.header("webhook-id");
    const signed = {
      id,
      timestamp: c.req.header("webhook-timestamp"),
      signature: c.req.header("webhook-signature"),
    };
    if (!id || !hasValidWebhookSignature(signed, push.secret, bytes, now()))
      return c.json({ error: "Unauthorized" }, 401);
    if (seen.has(id)) return c.json({ ok: true, duplicate: true });

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return c.json({ error: "Invalid body" }, 400);
    }
    const event = HubTaskChangedEventSchema.safeParse(body);
    if (!event.success) return c.json({ error: "Invalid body" }, 400);

    // Marked before the await, so a duplicate that arrives meanwhile is answered as one. A push
    // that fails here is forgotten again, so the hub's retry of it is not lost.
    seen.add(id);
    try {
      // Answers at once: the hub's read of the task runs after this response.
      await reader.accept(event.data);
    } catch (error) {
      seen.delete(id);
      throw error;
    }
    return c.json({ ok: true }, 202);
  });
  return app;
}

type SpaceChanges = Pick<ThreadEvents, "publishSpaceChange">;

/**
 * The hook `mountWebhookHttpRoutes` calls: it mounts the route on the same app, beside the Lead
 * webhooks. Only the Space-change signal and the job queue (to move nudge checks) are passed on,
 * never the deps' ability to send a message, so this route cannot start a run.
 */
export function forkMountHubEvents(
  app: Hono,
  deps: { prisma: PrismaClient; events: object; jobs?: Pick<JobPublisher, "enqueue"> },
  env: Env = process.env,
): void {
  const publish = (deps.events as Partial<SpaceChanges>).publishSpaceChange;
  const events: SpaceChanges | undefined =
    typeof publish === "function" ? { publishSpaceChange: publish.bind(deps.events) } : undefined;
  app.route("/", forkHubEventRoutes({ prisma: deps.prisma, events, jobs: deps.jobs }, env));
}
