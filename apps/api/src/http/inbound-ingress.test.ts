import { describe, expect, it, vi } from "vitest";
import { FORK_SESSIONLESS_ROUTES } from "../fork/fork-sessionless-routes.js"; // fork: focus board
import { inboundOnly, isInboundDelivery } from "./inbound-ingress.js";
import { INBOUND_DELIVERY_ROUTES, SESSIONLESS_ROUTES } from "./sessionless-routes.js";

describe("the inbound routes", () => {
  it("are sessionless routes, with the same reason", () => {
    for (const [key, reason] of Object.entries(INBOUND_DELIVERY_ROUTES)) {
      expect(SESSIONLESS_ROUTES[key], key).toBe(reason);
    }
  });

  // A new webhook added to SESSIONLESS_ROUTES alone would stay unreachable through the ingress.
  it("include every sessionless route that takes a delivery", () => {
    const deliveries = Object.keys(SESSIONLESS_ROUTES).filter(
      (key) =>
        /\/(webhook|github|inbound|events)(\/|$)/.test(key.split(" ")[1] ?? "") &&
        !(key in FORK_SESSIONLESS_ROUTES), // fork: focus board (tailnet only, never public)
    );
    expect(deliveries.sort()).toEqual(Object.keys(INBOUND_DELIVERY_ROUTES).sort());
  });
});

describe("isInboundDelivery", () => {
  it.each([
    ["POST", "/api/v1/bots/bot_1/webhook"],
    ["POST", "/api/v1/bots/bot_1/github"],
    ["GET", "/api/v1/messaging/webhook/whatsapp"],
    ["POST", "/api/v1/messaging/webhook/telegram"],
    ["POST", "/api/v1/email/inbound"],
    ["POST", "/api/meetings/events"],
  ])("lets %s %s through", (method, path) => {
    expect(isInboundDelivery(method, path)).toBe(true);
  });

  it.each([
    ["GET", "/"],
    ["GET", "/app"],
    ["POST", "/api/auth/sign-in/email"],
    ["GET", "/api/auth/capabilities"],
    ["POST", "/rpc/me"],
    ["GET", "/api/v1/bots/bot_1/webhook"],
    ["POST", "/api/v1/bots//webhook"],
    ["POST", "/api/v1/bots/bot_1/webhook/extra"],
    ["POST", "/api/v1/bots/bot_1/avatar"],
    ["GET", "/api/v1/messaging/webhook"],
    ["GET", "/health"],
    ["GET", "/internal/health"],
  ])("refuses %s %s", (method, path) => {
    expect(isInboundDelivery(method, path)).toBe(false);
  });
});

describe("inboundOnly", () => {
  const app = inboundOnly(() => new Response("app", { status: 200 }));

  it("answers 404 without reaching the app for any other path", async () => {
    const response = await app(new Request("https://hooks.example.test/api/auth/session"), {});
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });

  it("resolves dot segments before it decides", async () => {
    const response = await app(
      new Request("https://hooks.example.test/api/v1/bots/a/../../../auth/session", {
        method: "POST",
      }),
      {},
    );
    expect(response.status).toBe(404);
  });

  it("passes an inbound delivery to the app unchanged", async () => {
    const response = await app(
      new Request("https://hooks.example.test/api/v1/bots/bot_1/webhook", { method: "POST" }),
      {},
    );
    expect(await response.text()).toBe("app");
  });
});

describe("inboundOnly ceiling", () => {
  const post = (path = "/api/v1/bots/bot_1/webhook") =>
    new Request(`http://localhost${path}`, { method: "POST", body: "{}" });
  const ok = () => new Response("ok");

  it("answers 429 with Retry-After past the ceiling, before the app runs", async () => {
    const app = vi.fn((_request: Request, _env: unknown) => new Response("ok"));
    const handler = inboundOnly(app, { ceilingPerMinute: 3 });
    for (let i = 0; i < 3; i++) expect((await handler(post(), {})).status).toBe(200);
    const refused = await handler(post(), {});
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(app).toHaveBeenCalledTimes(3);
  });

  it("starts a new window after a minute", async () => {
    let clock = 1_000;
    const handler = inboundOnly(ok, { ceilingPerMinute: 2, now: () => clock });
    await handler(post(), {});
    await handler(post(), {});
    expect((await handler(post(), {})).status).toBe(429);
    clock += 60_001;
    expect((await handler(post(), {})).status).toBe(200);
  });

  it("is shared by every inbound route", async () => {
    const handler = inboundOnly(ok, { ceilingPerMinute: 2 });
    await handler(post("/api/v1/bots/a/webhook"), {});
    await handler(post("/api/v1/bots/b/webhook"), {});
    expect((await handler(post("/api/v1/email/inbound"), {})).status).toBe(429);
  });

  it("does not count paths it refuses", async () => {
    const handler = inboundOnly(ok, { ceilingPerMinute: 2 });
    for (let i = 0; i < 50; i++) expect((await handler(post("/rpc/me"), {})).status).toBe(404);
    expect((await handler(post(), {})).status).toBe(200);
    expect((await handler(post(), {})).status).toBe(200);
    expect((await handler(post(), {})).status).toBe(429);
  });

  it("never limits the unwrapped app, which the app port serves", async () => {
    const app = vi.fn((_request: Request, _env: unknown) => new Response("ok"));
    inboundOnly(app, { ceilingPerMinute: 1 });
    for (let i = 0; i < 20; i++) expect((await app(post(), {})).status).toBe(200);
  });

  it("is off at 0, and the default lets 600 a minute through", async () => {
    const off = inboundOnly(ok, { ceilingPerMinute: 0 });
    for (let i = 0; i < 700; i++) expect((await off(post(), {})).status).toBe(200);
    const byDefault = inboundOnly(ok);
    for (let i = 0; i < 600; i++) expect((await byDefault(post(), {})).status).toBe(200);
    expect((await byDefault(post(), {})).status).toBe(429);
  });
});
