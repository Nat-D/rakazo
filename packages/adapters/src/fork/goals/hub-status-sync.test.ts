import { HubObserverTaskSchema } from "@rakazo/contracts/fork";
import { describe, expect, it, vi } from "vitest";
import type { HubFeedPage, HubObserverClient } from "./hub-observer-client.js";
import { HubObserverError } from "./hub-observer-client.js";
import { createHubPushReader } from "./hub-push.js";
import { createHubStatusReconciler, reconcileHubTaskStatuses } from "./hub-status-sync.js";
import { fakeHubDb } from "./hub-sync.test-support.js";

const CONFIG = {
  origin: "https://hub.example.test",
  token: "hubobs_fake-token-for-tests-only-000",
  webhookSecret: null,
};
const task = (input: Record<string, unknown>) => HubObserverTaskSchema.parse(input);

function fakeClient(answers: {
  tasks?: (ids: readonly string[]) => Record<string, unknown>[];
  feed?: (cursor: string | null) => HubFeedPage | Error;
}) {
  const client = {
    readTasks: vi.fn(async (ids: readonly string[]) =>
      (answers.tasks?.(ids) ?? ids.map((id) => ({ id, state: "unknown" }))).map(task),
    ),
    readFeed: vi.fn(async (cursor: string | null) => {
      const page = answers.feed?.(cursor) ?? { tasks: [], cursor: "c", more: false };
      if (page instanceof Error) throw page;
      return page;
    }),
    blockedUntil: () => null,
  };
  return client satisfies HubObserverClient;
}

const linkedGoal = {
  items: [{ id: "item-1", spaceId: "space-1" }],
  links: [{ itemId: "item-1", hubTaskIds: ["T-1"] }],
};

function events() {
  const published: [string, string][] = [];
  return {
    published,
    events: {
      publishSpaceChange: async (spaceId: string, kind: string) => {
        published.push([spaceId, kind]);
      },
    } as never,
  };
}

describe("hub status poll", () => {
  it("reads a newly linked task by id and caches it for the Space that links it", async () => {
    const db = fakeHubDb(linkedGoal);
    const client = fakeClient({ tasks: () => [{ id: "T-1", state: "running", changeSeq: 3 }] });
    const signal = events();
    await reconcileHubTaskStatuses({ ...db, ...signal, client, config: CONFIG });

    expect(client.readTasks).toHaveBeenCalledWith(["T-1"]);
    expect(db.statuses).toMatchObject([
      { spaceId: "space-1", taskId: "T-1", state: "running", changeSeq: 3 },
    ]);
    expect(signal.published).toEqual([["space-1", "goals"]]);
  });

  it("makes no hub call while no goal links a task that can still change", async () => {
    const db = fakeHubDb({ items: [], links: [] });
    const client = fakeClient({});
    await reconcileHubTaskStatuses({ ...db, client, config: CONFIG });
    expect(client.readTasks).not.toHaveBeenCalled();
    expect(client.readFeed).not.toHaveBeenCalled();
  });

  it("follows the feed from start, stores the cursor verbatim and sends it back", async () => {
    const db = fakeHubDb(linkedGoal);
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "queued", changeSeq: 1 });
    const client = fakeClient({
      feed: (cursor) =>
        cursor === null
          ? {
              tasks: [task({ id: "T-1", state: "running", changeSeq: 5 })],
              cursor: "a/b==",
              more: true,
            }
          : {
              tasks: [task({ id: "T-9", state: "done", changeSeq: 6 })],
              cursor: "c+d",
              more: false,
            },
    });
    await reconcileHubTaskStatuses({ ...db, client, config: CONFIG });

    expect(client.readFeed.mock.calls).toEqual([
      [null, { followUp: false }],
      ["a/b==", { followUp: true }],
    ]);
    expect(db.state.cursor).toBe("c+d");
    // A task no goal links is not cached.
    expect(db.statuses).toMatchObject([{ taskId: "T-1", state: "running", changeSeq: 5 }]);
  });

  it("ignores a feed entry older than the cached one", async () => {
    const db = fakeHubDb(linkedGoal);
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "running", changeSeq: 9 });
    const client = fakeClient({
      feed: () => ({
        tasks: [task({ id: "T-1", state: "queued", changeSeq: 4 })],
        cursor: "c",
        more: false,
      }),
    });
    const signal = events();
    await reconcileHubTaskStatuses({ ...db, ...signal, client, config: CONFIG });
    expect(db.statuses).toMatchObject([{ state: "running", changeSeq: 9 }]);
    expect(signal.published).toEqual([]);
  });

  it("marks a task the feed says left scope as unknown", async () => {
    const db = fakeHubDb(linkedGoal);
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "running", changeSeq: 2 });
    const client = fakeClient({
      feed: () => ({
        tasks: [task({ id: "T-1", state: "unknown", changeSeq: 3 })],
        cursor: "c",
        more: false,
      }),
    });
    await reconcileHubTaskStatuses({ ...db, client, config: CONFIG });
    expect(db.statuses).toMatchObject([{ state: "unknown", changeSeq: 3 }]);
  });

  it("starts the feed again from the beginning after a cursor reset (410)", async () => {
    const db = fakeHubDb(linkedGoal);
    db.state.cursor = "old";
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "queued", changeSeq: 1 });
    const client = fakeClient({ feed: () => new HubObserverError("cursor_reset", 410) });
    await reconcileHubTaskStatuses({ ...db, client, config: CONFIG });
    expect(db.state.cursor).toBeNull();
  });

  it("drops cache rows no goal links any more", async () => {
    const db = fakeHubDb({ items: [], links: [] });
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "running", changeSeq: 1 });
    await reconcileHubTaskStatuses({ ...db, client: fakeClient({}), config: CONFIG });
    expect(db.statuses).toEqual([]);
  });

  it("runs at most once per 45 s", async () => {
    let now = 0;
    const db = fakeHubDb(linkedGoal);
    const client = fakeClient({});
    const pass = createHubStatusReconciler({
      ...db,
      client,
      config: CONFIG,
      now: () => new Date(now),
    });
    const calls = () => client.readTasks.mock.calls.length + client.readFeed.mock.calls.length;
    await pass();
    now += 44_000;
    await pass();
    expect(calls()).toBe(1);
    now += 1_000;
    await pass();
    expect(calls()).toBe(2);
  });
});

describe("hub push reader", () => {
  const cached = (changeSeq: number) => {
    const db = fakeHubDb(linkedGoal);
    db.statuses.push({ spaceId: "space-1", taskId: "T-1", state: "queued", changeSeq });
    return db;
  };

  it("reads a pushed task again with the push credit, then caches and signals it", async () => {
    const db = cached(4);
    const client = fakeClient({ tasks: () => [{ id: "T-1", state: "running", changeSeq: 5 }] });
    const signal = events();
    const reader = createHubPushReader({ ...db, ...signal, client, config: CONFIG });

    expect(await reader.accept({ type: "task.changed", id: "T-1", changeSeq: 5 })).toBe("queued");
    await reader.settled();
    expect(client.readTasks).toHaveBeenCalledWith(["T-1"], { credited: true });
    expect(db.statuses).toMatchObject([{ state: "running", changeSeq: 5 }]);
    expect(signal.published).toEqual([["space-1", "goals"]]);
  });

  it("ignores a push whose changeSeq is not newer than the cached one", async () => {
    const db = cached(7);
    const client = fakeClient({});
    const reader = createHubPushReader({ ...db, client, config: CONFIG });
    expect(await reader.accept({ type: "task.changed", id: "T-1", changeSeq: 6 })).toBe("ignored");
    expect(await reader.accept({ type: "task.changed", id: "T-1", changeSeq: 7 })).toBe("ignored");
    expect(client.readTasks).not.toHaveBeenCalled();
  });

  it("leaves a task no cached goal links to the poll", async () => {
    const client = fakeClient({});
    const reader = createHubPushReader({ ...fakeHubDb({}), client, config: CONFIG });
    expect(await reader.accept({ type: "task.changed", id: "T-8", changeSeq: 1 })).toBe("ignored");
  });

  it("reads pushes that arrive together in one batch", async () => {
    const db = cached(1);
    db.statuses.push({ spaceId: "space-1", taskId: "T-2", state: "queued", changeSeq: 1 });
    const client = fakeClient({});
    const reader = createHubPushReader({ ...db, client, config: CONFIG });
    await reader.accept({ type: "task.changed", id: "T-1", changeSeq: 2 });
    await reader.accept({ type: "task.changed", id: "T-2", changeSeq: 2 });
    await reader.settled();
    expect(client.readTasks.mock.calls).toEqual([[["T-1", "T-2"], { credited: true }]]);
  });
});
