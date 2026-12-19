import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall, ToolHandler } from "../../runs/tools/run-tool-gate.js";
import { taskTools } from "../../runs/tools/run-tools-tasks.js";
import { workTools } from "../../tools/builtin-work.tool-definition.js";
import { forkExtendToolDefinitions, forkWrapToolHandlers } from "../fork-tool-extensions.js";

const ON = { FORK_FOCUS_BOARD: "on" };

type Item = {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  title: string;
  status: string;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
};
type Link = { itemId: string; spaceId: string; botId: string } & Record<string, unknown>;

/** The scratchpad and link tables, filtered like the database would. */
function fakeDb() {
  const items = new Map<string, Item>();
  const links = new Map<string, Link>();
  const at = new Date("2026-12-05T00:00:00Z");
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) =>
      value && typeof value === "object" && "in" in value
        ? (value.in as unknown[]).includes(row[key])
        : row[key] === value,
    );
  const linkFields = (row: Link) => ({
    itemId: row.itemId,
    hubTaskIds: row.hubTaskIds ?? [],
    officeTaskId: row.officeTaskId ?? null,
    officeTaskUrl: row.officeTaskUrl ?? null,
    waitingOnNat: row.waitingOnNat ?? null,
    waitingOnNatSince: row.waitingOnNatSince ?? null,
    nudgePaused: row.nudgePaused ?? false,
    lastRunId: row.lastRunId ?? null,
    version: row.version ?? 0,
    lastClearedReason: row.lastClearedReason ?? null,
    lastClearedAt: row.lastClearedAt ?? null,
  });
  const prisma = {
    scratchpadItem: {
      create: vi.fn(async ({ data }: { data: Omit<Item, "id" | "createdAt" | "updatedAt"> }) => {
        const row = { ...data, id: `item-${items.size + 1}`, createdAt: at, updatedAt: at };
        items.set(row.id, row);
        return row;
      }),
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          [...items.values()].find((row) => matches(row, where)) ?? null,
      ),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        [...items.values()].filter((row) => matches(row, { spaceId: where.spaceId })),
      ),
      updateManyAndReturn: vi.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Partial<Item> }) => {
          const row = [...items.values()].find((candidate) => matches(candidate, where));
          if (!row) return [];
          Object.assign(row, data);
          return [row];
        },
      ),
    },
    forkGoalLink: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        [...links.values()].filter((row) => matches(row, where)).map(linkFields),
      ),
      findUnique: vi.fn(async ({ where }: { where: { itemId: string } }) => {
        const row = links.get(where.itemId);
        return row ? linkFields(row) : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { itemId: string } }) =>
        linkFields(links.get(where.itemId)!),
      ),
      create: vi.fn(async ({ data }: { data: Link }) => {
        const row = { hubTaskIds: [], ...data };
        links.set(data.itemId, row);
        return linkFields(row);
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { itemId: string; version: number };
          data: { version: { increment: number } } & Record<string, unknown>;
        }) => {
          const row = links.get(where.itemId);
          if (!row || row.version !== where.version) return { count: 0 };
          Object.assign(row, data, { version: (row.version as number) + data.version.increment });
          return { count: 1 };
        },
      ),
    },
    bot: { findUnique: vi.fn(async () => ({ thread: { id: "thread-1" } })) },
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
  };
  const events = { publishSpaceChange: vi.fn(async () => undefined) };
  const ctx = {
    deps: { prisma, events },
    run: { id: "run-1", spaceId: "s", userId: "u", startedAt: at, createdAt: at },
    bot: { id: "b" },
  } as unknown as RunContext;
  return { prisma, events, ctx, items, links };
}

function handlers(env: Record<string, string> = ON) {
  const map = new Map<string, ToolHandler>(Object.entries(taskTools));
  forkWrapToolHandlers(map, env);
  return map;
}

const call = (name: string, args: Record<string, unknown>) =>
  ({ name, args, finish: async (result: unknown) => result }) as unknown as ToolCall;

async function run(name: string, args: Record<string, unknown>, db = fakeDb()) {
  const result = await handlers().get(name)!(db.ctx, call(name, args));
  return { result: result as Record<string, unknown>, db };
}

describe("scratchpad tools with goal links", () => {
  it("adds an item with its links and records the calling run", async () => {
    const { result, db } = await run("scratchpad_add", {
      title: "Billing export",
      hubTaskIds: ["t-2871"],
      officeTaskUrl: "https://office.example/tasks/7",
    });
    expect(result.item).toMatchObject({
      title: "Billing export",
      links: { hubTaskIds: ["T-2871"], officeTaskUrl: "https://office.example/tasks/7" },
    });
    expect(db.links.get("item-1")).toMatchObject({
      spaceId: "s",
      botId: "b",
      hubTaskIds: ["T-2871"],
      lastRunId: "run-1",
    });
  });

  it("signals a goals change once the links are saved", async () => {
    const { db } = await run("scratchpad_add", { title: "Billing export", hubTaskIds: ["T-1"] });
    expect(db.events.publishSpaceChange).toHaveBeenCalledWith("s", "goals");
  });

  it("refuses an invalid link without calling the upstream handler", async () => {
    const { result, db } = await run("scratchpad_add", {
      title: "Billing export",
      officeTaskUrl: "http://office.example/7",
    });
    expect(result).toHaveProperty("error");
    expect(db.prisma.scratchpadItem.create).not.toHaveBeenCalled();
    expect(db.links.size).toBe(0);
  });

  it("adds hub ids on update instead of replacing them, and removes the listed ones", async () => {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Goal", hubTaskIds: ["T-1", "T-2"] }, db);
    const { result } = await run(
      "scratchpad_update",
      { itemId: "item-1", notes: "filed more", hubTaskIds: ["T-3"], removeHubTaskIds: ["T-1"] },
      db,
    );
    expect(result.item).toMatchObject({
      notes: "filed more",
      links: { hubTaskIds: ["T-2", "T-3"] },
    });
  });

  it("saves a link-only update that upstream would refuse as empty", async () => {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Goal" }, db);
    const { result } = await run(
      "scratchpad_update",
      { itemId: "item-1", officeTaskId: "OT-9" },
      db,
    );
    expect(result.item).toMatchObject({ id: "item-1", links: { officeTaskId: "OT-9" } });
    expect(db.prisma.scratchpadItem.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it("refuses a link-only update of another bot's item", async () => {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Goal" }, db);
    db.items.get("item-1")!.botId = "other";
    const { result } = await run(
      "scratchpad_update",
      { itemId: "item-1", hubTaskIds: ["T-1"] },
      db,
    );
    expect(result).toEqual({ error: "Scratchpad item not found." });
    expect(db.links.get("item-1")?.hubTaskIds).toEqual([]);
  });

  it("keeps the item and says so when the links cannot be saved", async () => {
    const db = fakeDb();
    db.prisma.$transaction.mockRejectedValueOnce(new Error("database unavailable"));
    const { result } = await run("scratchpad_add", { title: "Goal", hubTaskIds: ["T-1"] }, db);
    expect(result.item).toMatchObject({ id: "item-1" });
    expect(result.linksError).toEqual(expect.any(String));
  });

  it("lists each item's links", async () => {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Linked", hubTaskIds: ["T-1"] }, db);
    await run("scratchpad_add", { title: "Plain" }, db);
    const { result } = await run("scratchpad_list", {}, db);
    expect(result.items).toEqual([
      expect.objectContaining({ title: "Linked", links: { hubTaskIds: ["T-1"] } }),
      expect.not.objectContaining({ links: expect.anything() }),
    ]);
  });
});

describe("scratchpad tools with waitingOnNat (D21)", () => {
  async function marked(reason: string) {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Goal", waitingOnNat: reason }, db);
    return db;
  }

  it("sets the trimmed reason on add, with its time, and leaves the item open", async () => {
    const db = fakeDb();
    const { result } = await run(
      "scratchpad_add",
      { title: "Goal", waitingOnNat: "  plan PR #31 " },
      db,
    );
    expect(result.item).toMatchObject({
      status: "open",
      links: { waitingOnNat: "plan PR #31", waitingOnNatSince: expect.any(Date) },
    });
  });

  it("saves a waitingOnNat-only update that upstream would refuse as empty", async () => {
    const db = fakeDb();
    await run("scratchpad_add", { title: "Goal" }, db);
    const { result } = await run(
      "scratchpad_update",
      { itemId: "item-1", waitingOnNat: "plan PR #31" },
      db,
    );
    expect(result.item).toMatchObject({ links: { waitingOnNat: "plan PR #31" } });
    expect(db.prisma.scratchpadItem.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it("replaces the reason on update", async () => {
    const db = await marked("plan PR #31");
    await run("scratchpad_update", { itemId: "item-1", waitingOnNat: "merge PR #31" }, db);
    expect(db.links.get("item-1")).toMatchObject({ waitingOnNat: "merge PR #31" });
  });

  it("clears the reason and its time on an empty string", async () => {
    const db = await marked("plan PR #31");
    const { result } = await run("scratchpad_update", { itemId: "item-1", waitingOnNat: "" }, db);
    expect(db.links.get("item-1")).toMatchObject({ waitingOnNat: null, waitingOnNatSince: null });
    expect(result.item).not.toHaveProperty("links");
  });

  it("keeps the reason when an update omits it", async () => {
    const db = await marked("plan PR #31");
    await run("scratchpad_update", { itemId: "item-1", notes: "still waiting" }, db);
    expect(db.links.get("item-1")).toMatchObject({ waitingOnNat: "plan PR #31" });
  });

  it("refuses a reason over 120 characters without writing", async () => {
    const db = await marked("plan PR #31");
    const { result } = await run(
      "scratchpad_update",
      { itemId: "item-1", waitingOnNat: "x".repeat(121) },
      db,
    );
    expect(result).toHaveProperty("error");
    expect(db.links.get("item-1")).toMatchObject({ waitingOnNat: "plan PR #31" });
  });

  it("offers waitingOnNat on both tools only with the switch on", () => {
    for (const name of ["scratchpad_add", "scratchpad_update"]) {
      const on = forkExtendToolDefinitions(workTools, ON).find((tool) => tool.name === name)!;
      expect(on.inputSchema.properties).toHaveProperty("waitingOnNat");
      const off = forkExtendToolDefinitions(workTools, {}).find((tool) => tool.name === name)!;
      expect(off.inputSchema.properties).not.toHaveProperty("waitingOnNat");
    }
  });
});

describe("with the Focus board switch off", () => {
  it("leaves the upstream handlers and tool definitions as they are", () => {
    const map = new Map<string, ToolHandler>(Object.entries(taskTools));
    forkWrapToolHandlers(map, {});
    expect(map.get("scratchpad_add")).toBe(taskTools.scratchpad_add);
    expect(forkExtendToolDefinitions(workTools, {})).toBe(workTools);
  });

  it("adds the link parameters to copies of the upstream definitions only when on", () => {
    const add = workTools.find((tool) => tool.name === "scratchpad_add")!;
    const extended = forkExtendToolDefinitions(workTools, ON).find((tool) => tool === add);
    expect(extended).toBeUndefined();
    const copy = forkExtendToolDefinitions(workTools, ON).find(
      (tool) => tool.name === "scratchpad_add",
    )!;
    expect(Object.keys(copy.inputSchema.properties as object)).toEqual(
      expect.arrayContaining(["title", "hubTaskIds", "officeTaskId", "officeTaskUrl"]),
    );
    expect(add.inputSchema.properties).not.toHaveProperty("hubTaskIds");
  });
});
