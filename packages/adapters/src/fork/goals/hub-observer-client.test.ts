import { describe, expect, it, vi } from "vitest";
import type { HubObserverClient } from "./hub-observer-client.js";
import { createHubObserverClient, HubObserverError } from "./hub-observer-client.js";

const TOKEN = "hubobs_fake-token-for-tests-only-000";
const CONFIG = { origin: "https://hub.example.test:8443", token: TOKEN, webhookSecret: null };

type Call = { url: URL; init: RequestInit };

function fakeHub(answer: (url: URL) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init: init ?? {} });
    return answer(url);
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

async function failure(promise: Promise<unknown>): Promise<HubObserverError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HubObserverError);
  return error as HubObserverError;
}

describe("hub observer client", () => {
  it("reads a batch from the configured origin with the bearer token and no redirects", async () => {
    const hub = fakeHub(() =>
      json({
        tasks: [
          { id: "T-2", state: "running", changeSeq: 7 },
          { id: "T-1", state: "done" },
        ],
      }),
    );
    const client = createHubObserverClient(CONFIG, { fetch: hub.fetch });
    const tasks = await client.readTasks(["T-1", "T-2", "T-3"]);

    const [call] = hub.calls;
    expect(call?.url.origin).toBe(CONFIG.origin);
    expect(call?.url.pathname).toBe("/api/observer/tasks");
    expect(call?.url.searchParams.get("ids")).toBe("T-1,T-2,T-3");
    expect(new Headers(call?.init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call?.init.redirect).toBe("error");
    // In request order; an id the hub left out is unknown.
    expect(tasks.map((task) => [task.id, task.state])).toEqual([
      ["T-1", "done"],
      ["T-2", "running"],
      ["T-3", "unknown"],
    ]);
  });

  it("refuses a batch that is empty, over 100 ids or malformed without calling the hub", async () => {
    const hub = fakeHub(() => json({ tasks: [] }));
    const client = createHubObserverClient(CONFIG, { fetch: hub.fetch });
    const many = Array.from({ length: 101 }, (_, index) => `T-${index + 1}`);
    await expect(client.readTasks([])).rejects.toThrow(RangeError);
    await expect(client.readTasks(many)).rejects.toThrow(RangeError);
    await expect(client.readTasks(["T-1", "t-2"])).rejects.toThrow(RangeError);
    expect(hub.calls).toHaveLength(0);
  });

  it("reads lenient values as unknown instead of failing the batch", async () => {
    const hub = fakeHub(() =>
      json({
        tasks: [
          {
            id: "T-1",
            state: "teleporting",
            needsHumanReason: "new-reason",
            waitUntil: "soon",
            sessions: [{ id: "s-1", state: "running" }, { bogus: true }],
          },
        ],
      }),
    );
    const [task] = await createHubObserverClient(CONFIG, { fetch: hub.fetch }).readTasks(["T-1"]);
    expect(task).toMatchObject({
      state: "unknown",
      needsHumanReason: null,
      waitUntil: null,
      sessions: [{ id: "s-1", state: "running" }],
    });
  });

  it.each([
    [400, "bad_request"],
    [401, "unauthorized"],
    [503, "unavailable"],
  ] as const)("turns HTTP %i into %s", async (status, kind) => {
    const hub = fakeHub(() => json({ error: "x" }, status));
    const error = await failure(
      createHubObserverClient(CONFIG, { fetch: hub.fetch }).readTasks(["T-1"]),
    );
    expect(error).toMatchObject({ kind, status });
  });

  it("round-trips the feed cursor verbatim and asks from start without one", async () => {
    const cursor = "opaque:abc/def==";
    const hub = fakeHub((url) =>
      url.searchParams.get("changed_since") === "start"
        ? json({ tasks: [{ id: "T-1", state: "queued", changeSeq: 1 }], cursor, more: true })
        : json({ tasks: [], cursor: "next", more: false }),
    );
    const client = createHubObserverClient(CONFIG, { fetch: hub.fetch });
    const first = await client.readFeed(null, { limit: 500 });
    const second = await client.readFeed(first.cursor, { followUp: true });

    expect(first).toMatchObject({ cursor, more: true });
    expect(second).toMatchObject({ cursor: "next", more: false });
    expect(hub.calls.map((call) => call.url.searchParams.get("changed_since"))).toEqual([
      "start",
      cursor,
    ]);
    expect(hub.calls[0]?.url.searchParams.get("limit")).toBe("200");
    expect(hub.calls[0]?.url.searchParams.has("ids")).toBe(false);
  });

  it("reports a reset cursor (410)", async () => {
    const hub = fakeHub(() => json({ error: "cursor_reset" }, 410));
    const error = await failure(
      createHubObserverClient(CONFIG, { fetch: hub.fetch }).readFeed("old"),
    );
    expect(error.kind).toBe("cursor_reset");
  });

  it("honours Retry-After on a 429 and makes no call until it passes", async () => {
    let now = 1_000_000;
    const hub = fakeHub(() => json({ error: "rate_limited" }, 429, { "retry-after": "90" }));
    const client = createHubObserverClient(CONFIG, { fetch: hub.fetch, now: () => now });
    expect(await failure(client.readTasks(["T-1"]))).toMatchObject({
      kind: "rate_limited",
      retryAfterMs: 90_000,
    });
    expect(client.blockedUntil()).toEqual(new Date(now + 90_000));

    now += 60_000;
    // Credited reads and follow-up pages wait for the hub too.
    await failure(client.readTasks(["T-1"], { credited: true }));
    await failure(client.readFeed("c", { followUp: true }));
    expect(hub.calls).toHaveLength(1);
    now += 31_000;
    expect(client.blockedUntil()).toBeNull();
  });

  it("spends the hub's bucket of 5 locally, one more every 45 s; follow-ups are free", async () => {
    let now = 0;
    const hub = fakeHub(() => json({ tasks: [], cursor: "c", more: true }));
    const client: HubObserverClient = createHubObserverClient(CONFIG, {
      fetch: hub.fetch,
      now: () => now,
    });
    for (let call = 0; call < 5; call += 1) await client.readFeed("c");
    await client.readFeed("c", { followUp: true });
    expect((await failure(client.readFeed("c"))).kind).toBe("rate_limited");
    expect(hub.calls).toHaveLength(6);
    now += 45_000;
    await client.readFeed("c");
    expect(hub.calls).toHaveLength(7);
  });

  it("tells how many calls the local bucket allows without spending one", async () => {
    let now = 0;
    const hub = fakeHub(() => json({ tasks: [], cursor: "c", more: false }));
    const client = createHubObserverClient(CONFIG, { fetch: hub.fetch, now: () => now });
    for (let call = 0; call < 4; call += 1) await client.readFeed("c");
    expect(client.availableTokens()).toBe(1);
    expect(client.availableTokens()).toBe(1);
    await client.readFeed("c");
    expect(client.availableTokens()).toBe(0);
    now += 45_000;
    expect(client.availableTokens()).toBe(1);
    expect(hub.calls).toHaveLength(5);
  });

  it("times out a hub that does not answer", async () => {
    const fetch = ((_url: URL, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      )) as unknown as typeof globalThis.fetch;
    const error = await failure(
      createHubObserverClient(CONFIG, { fetch, timeoutMs: 20 }).readTasks(["T-1"]),
    );
    expect(error.kind).toBe("timeout");
  });

  it("refuses an oversized or malformed answer", async () => {
    const big = fakeHub(() => new Response("x".repeat(3 * 1024 * 1024), { status: 200 }));
    expect(
      (await failure(createHubObserverClient(CONFIG, { fetch: big.fetch }).readTasks(["T-1"])))
        .kind,
    ).toBe("invalid_response");
    const bad = fakeHub(() => json({ tasks: "nope", cursor: 3 }));
    expect(
      (await failure(createHubObserverClient(CONFIG, { fetch: bad.fetch }).readFeed(null))).kind,
    ).toBe("invalid_response");
  });

  it("never puts the token in an error", async () => {
    const thrown = fakeHub(() => {
      throw new Error(`socket closed for Bearer ${TOKEN}`);
    });
    const error = await failure(
      createHubObserverClient(CONFIG, { fetch: thrown.fetch }).readTasks(["T-1"]),
    );
    expect(error.kind).toBe("unavailable");
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain(TOKEN);
    expect(error.cause).toBeUndefined();
  });
});
