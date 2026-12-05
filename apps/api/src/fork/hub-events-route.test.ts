import { createHmac } from "node:crypto";
import type { HubPushReader } from "@rakazo/adapters/fork";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { inboundOnly } from "../http/inbound-ingress.js";
import { forkHubEventRoutes, forkMountHubEvents, HUB_EVENTS_PATH } from "./hub-events-route.js";

const SECRET = "fake-webhook-secret-for-tests-0000000";
const ENV = {
  FORK_FOCUS_BOARD: "on",
  HUB_OBSERVER_URL: "https://hub.example.test:8443",
  HUB_OBSERVER_TOKEN: "hubobs_fake-token-for-tests-only-000",
  HUB_OBSERVER_WEBHOOK_SECRET: SECRET,
};
const NOW_MS = Date.UTC(2026, 11, 5, 12);
const deps = { prisma: {} as PrismaClient };
const event = {
  type: "task.changed",
  id: "T-1234",
  changeSeq: 4711,
  updatedAt: "2026-12-05T12:00:00Z",
};

function fakeReader() {
  return { accept: vi.fn(async () => "queued" as const), settled: async () => {} };
}

function routes(env: Record<string, string | undefined> = ENV, reader = fakeReader()) {
  const app = forkHubEventRoutes(deps, env, {
    now: () => NOW_MS,
    reader: reader as unknown as HubPushReader,
  });
  return { app, reader };
}

function push(
  body: string = JSON.stringify(event),
  options: { id?: string; timestampMs?: number; secret?: string } = {},
) {
  const id = options.id ?? "msg_obs_T-1234_4711";
  const timestamp = String(Math.floor((options.timestampMs ?? NOW_MS) / 1000));
  const signature = createHmac("sha256", options.secret ?? SECRET)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request(`http://127.0.0.1:3100${HUB_EVENTS_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
      "x-hub-observer": "1",
    },
    body,
  });
}

describe("hub events route", () => {
  it("accepts a signed push at once and hands it to the reader", async () => {
    const { app, reader } = routes();
    const response = await app.request(push());
    expect(response.status).toBe(202);
    expect(reader.accept).toHaveBeenCalledWith(event);
  });

  it("refuses a bad signature", async () => {
    const { app, reader } = routes();
    const response = await app.request(
      push(undefined, { secret: "another-secret-0000000000000000000" }),
    );
    expect(response.status).toBe(401);
    expect(reader.accept).not.toHaveBeenCalled();
  });

  it("refuses a stale timestamp", async () => {
    const { app, reader } = routes();
    const response = await app.request(push(undefined, { timestampMs: NOW_MS - 10 * 60_000 }));
    expect(response.status).toBe(401);
    expect(reader.accept).not.toHaveBeenCalled();
  });

  it("answers a repeated webhook-id without reading again", async () => {
    const { app, reader } = routes();
    expect((await app.request(push())).status).toBe(202);
    const again = await app.request(push());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    expect(reader.accept).toHaveBeenCalledTimes(1);
  });

  it("answers a duplicate that arrives while the first is still being accepted", async () => {
    const held = deferred<"queued">();
    const reader = { accept: vi.fn(() => held.promise), settled: async () => {} };
    const { app } = routes(ENV, reader as never);
    const first = app.request(push());
    await vi.waitFor(() => expect(reader.accept).toHaveBeenCalledTimes(1));
    const again = await app.request(push());
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    held.resolve("queued");
    expect((await first).status).toBe(202);
    expect(reader.accept).toHaveBeenCalledTimes(1);
  });

  it("accepts a retry of a push whose accept failed", async () => {
    const reader = fakeReader();
    reader.accept.mockRejectedValueOnce(new Error("database unavailable"));
    const { app } = routes(ENV, reader);
    expect((await app.request(push())).status).toBe(500);
    expect((await app.request(push())).status).toBe(202);
    expect(reader.accept).toHaveBeenCalledTimes(2);
  });

  it("refuses a body over 16 KiB before checking anything", async () => {
    const { app, reader } = routes();
    const response = await app.request(push(JSON.stringify({ ...event, pad: "x".repeat(17_000) })));
    expect(response.status).toBe(413);
    expect(reader.accept).not.toHaveBeenCalled();
  });

  it("refuses a signed body that is not a task.changed event", async () => {
    const { app } = routes();
    expect((await app.request(push(JSON.stringify({ ...event, id: "T-12; drop" })))).status).toBe(
      400,
    );
    expect((await app.request(push("not json", { id: "msg_2" }))).status).toBe(400);
  });

  it("is not mounted while the switch, the hub or its webhook secret is unset", async () => {
    for (const env of [
      { ...ENV, FORK_FOCUS_BOARD: undefined },
      { ...ENV, HUB_OBSERVER_TOKEN: undefined },
      { ...ENV, HUB_OBSERVER_WEBHOOK_SECRET: undefined },
    ]) {
      const { app, reader } = routes(env);
      expect((await app.request(push())).status).toBe(404);
      expect(reader.accept).not.toHaveBeenCalled();
    }
  });

  it("is never served by the public inbound-only listener (3101)", async () => {
    const { app, reader } = routes();
    const publicListener = inboundOnly(app.fetch, { ceilingPerMinute: 0 });
    expect((await publicListener(push(), {})).status).toBe(404);
    expect(reader.accept).not.toHaveBeenCalled();
  });

  it("is mounted beside the Lead webhooks without the power to send a message", async () => {
    const app = new Hono();
    const events = { sendUserMessage: vi.fn(), publishSpaceChange: vi.fn(async () => {}) };
    const prisma = { forkHubTaskStatus: { findMany: vi.fn(async () => []) } };
    forkMountHubEvents(app, { prisma: prisma as unknown as PrismaClient, events }, ENV);
    const response = await app.request(push(undefined, { timestampMs: Date.now() }));
    expect(response.status).toBe(202);
    expect(prisma.forkHubTaskStatus.findMany).toHaveBeenCalled();
    expect(events.sendUserMessage).not.toHaveBeenCalled();
  });
});
