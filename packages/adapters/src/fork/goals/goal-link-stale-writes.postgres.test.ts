import { waitingOnNatClearedNotice } from "@rakazo/contracts/fork";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem } from "@rakazo/db";
import { clearGoalWaitingOnNat } from "@rakazo/db/fork";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { taskTools } from "../../runs/tools/run-tools-tasks.js";
import { wrapScratchpadUpdate } from "./goal-link-tools.js";

const postgres = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * Fork only: stale bot writes never restore a cleared mark (docs/plans/focus-board-v2-chief-triage.md,
 * A8, PR 0). Each case holds a bot's `scratchpad_update` after it read the link row and before
 * its item write and link save, lets a clear commit, then releases it. Each case also runs in the
 * reversed order, the save committing before the clear, where the clear wins.
 */
postgres("stale goal link writes (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `stale-org-${suffix}`,
    spaceId: `stale-space-${suffix}`,
    userId: `stale-user-${suffix}`,
    botId: `stale-bot-${suffix}`,
    itemId: `stale-item-${suffix}`,
  };
  const threadId = `${ids.botId}-thread`;
  const markedAt = new Date(Date.now() - 2 * 3_600_000);
  /** A run that started before the clear, and one that started after it. */
  const olderRun = { id: "run-older", startedAt: new Date(Date.now() - 3_600_000) };
  const newerRun = { id: "run-newer", startedAt: new Date(Date.now() + 3_600_000) };
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const update = wrapScratchpadUpdate(taskTools.scratchpad_update!);

  /** The calling run's context; with `hold`, its link read waits for `release` once it returned. */
  function context(run: { id: string; startedAt: Date }, hold?: { release: Promise<void> }) {
    const read = deferred();
    const links = new Proxy(prisma.forkGoalLink, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "findMany" || !hold)
          return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const rows = await value.apply(target, args);
          read.resolve();
          await hold.release;
          return rows;
        };
      },
    });
    const client = new Proxy(prisma, {
      get(target, key) {
        if (key === "forkGoalLink") return links;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ctx = {
      deps: { prisma: client, events: { publishSpaceChange: vi.fn(async () => undefined) } },
      run: { ...run, spaceId: ids.spaceId, userId: ids.userId, createdAt: run.startedAt },
      bot: { id: ids.botId },
    } as unknown as RunContext;
    return { ctx, read: read.promise };
  }

  const toolCall = (args: Record<string, unknown>) =>
    ({
      name: "scratchpad_update",
      args: { itemId: ids.itemId, ...args },
      finish: async (result: unknown) => result,
    }) as unknown as ToolCall;

  /** Runs an update to the end. */
  const updateNow = (run: { id: string; startedAt: Date }, args: Record<string, unknown>) =>
    system(async () => (await update(context(run).ctx, toolCall(args))) as Record<string, unknown>);

  /** Starts an update and returns once it read the link row; `finish` lets it save. */
  async function updateHeld(run: { id: string; startedAt: Date }, args: Record<string, unknown>) {
    const release = deferred();
    const { ctx, read } = context(run, { release: release.promise });
    const done = system(async () => (await update(ctx, toolCall(args))) as Record<string, unknown>);
    await read;
    return {
      finish: () => {
        release.resolve();
        return done;
      },
    };
  }

  const ownerClear = () =>
    system(() => clearGoalWaitingOnNat(prisma, { spaceId: ids.spaceId, itemId: ids.itemId }));
  const botClear = () => updateNow(newerRun, { waitingOnNat: "" });
  const link = () =>
    system(() => prisma.forkGoalLink.findUniqueOrThrow({ where: { itemId: ids.itemId } }));
  const item = () =>
    system(() => prisma.scratchpadItem.findUniqueOrThrow({ where: { id: ids.itemId } }));
  const systemRows = () =>
    system(() =>
      prisma.message.findMany({ where: { threadId, role: "system" }, select: { blocks: true } }),
    );

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    await system(async () => {
      await prisma.organization.create({
        data: {
          id: ids.organizationId,
          name: "Org",
          slug: ids.organizationId,
          createdAt: new Date(),
        },
      });
      await prisma.space.create({
        data: { id: ids.spaceId, organizationId: ids.organizationId, name: ids.spaceId },
      });
      await prisma.user.create({
        data: {
          id: ids.userId,
          name: "u",
          email: `${ids.userId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await prisma.bot.create({
        data: { id: ids.botId, spaceId: ids.spaceId, userId: ids.userId, name: "b", color: "#000" },
      });
      await prisma.thread.create({
        data: { id: threadId, spaceId: ids.spaceId, botId: ids.botId, userId: ids.userId },
      });
    });
  });

  /** Each case starts from an open item marked "plan PR #31" at `markedAt`, at version 1. */
  beforeEach(async () => {
    await system(async () => {
      await prisma.message.deleteMany({ where: { threadId } });
      await prisma.scratchpadItem.deleteMany({ where: { botId: ids.botId } });
      await prisma.scratchpadItem.create({
        data: {
          id: ids.itemId,
          spaceId: ids.spaceId,
          botId: ids.botId,
          userId: ids.userId,
          title: "Ship the plan",
        },
      });
      await prisma.forkGoalLink.create({
        data: {
          itemId: ids.itemId,
          spaceId: ids.spaceId,
          botId: ids.botId,
          waitingOnNat: "plan PR #31",
          waitingOnNatSince: markedAt,
          version: 1,
        },
      });
    });
  });

  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await prisma.organization.deleteMany({ where: { id: ids.organizationId } });
      await prisma.user.deleteMany({ where: { id: ids.userId } });
    });
    await prisma.$disconnect();
    await db.pool.end();
  });

  describe("an update that read before the clear and saves after it", () => {
    it("(a) a notes-only update keeps an owner clear, its values and its single notice", async () => {
      const held = await updateHeld(olderRun, { notes: "drafted the outline" });
      await ownerClear();
      const cleared = await link();
      expect(cleared).toMatchObject({
        waitingOnNat: null,
        waitingOnNatSince: null,
        version: 2,
        lastClearedReason: "plan PR #31",
        lastClearedAt: expect.any(Date),
      });
      const result = await held.finish();
      expect(result.item).toMatchObject({ notes: "drafted the outline" });
      expect(result.item).not.toHaveProperty("links");
      expect(await link()).toMatchObject({
        waitingOnNat: null,
        waitingOnNatSince: null,
        version: 3,
        lastClearedReason: "plan PR #31",
        lastClearedAt: cleared.lastClearedAt,
      });
      expect((await item()).notes).toBe("drafted the outline");
      expect(await systemRows()).toEqual([
        { blocks: [{ kind: "meta", text: waitingOnNatClearedNotice(ids.itemId, "plan PR #31") }] },
      ]);
    });

    it("(b) a notes-only update from an older run keeps the bot's own later clear", async () => {
      const held = await updateHeld(olderRun, { notes: "drafted the outline" });
      await botClear();
      expect(await link()).toMatchObject({
        waitingOnNat: null,
        version: 2,
        lastClearedReason: "plan PR #31",
        lastClearedAt: expect.any(Date),
      });
      await held.finish();
      expect(await link()).toMatchObject({ waitingOnNat: null, waitingOnNatSince: null });
      expect((await item()).notes).toBe("drafted the outline");
    });

    it("(c) a hub-task-only update saves the hub id and keeps the clear", async () => {
      const held = await updateHeld(olderRun, { hubTaskIds: ["T-8200"] });
      await ownerClear();
      await held.finish();
      expect(await link()).toMatchObject({
        hubTaskIds: ["T-8200"],
        waitingOnNat: null,
        waitingOnNatSince: null,
      });
    });

    it("(d) an older run's re-set with the same text does not restore the mark and says why", async () => {
      const held = await updateHeld(olderRun, {
        notes: "asked again",
        waitingOnNat: "plan PR #31",
      });
      await ownerClear();
      const result = await held.finish();
      expect(await link()).toMatchObject({ waitingOnNat: null, waitingOnNatSince: null });
      expect((await item()).notes).toBe("asked again");
      expect(result.waitingOnNatNotice).toMatch(/already answered/);
      expect(result.item).not.toHaveProperty("links");
    });

    it("(e) an older run's re-set with different text saves a new mark", async () => {
      const held = await updateHeld(olderRun, { waitingOnNat: "merge PR #31" });
      await ownerClear();
      const before = await link();
      const result = await held.finish();
      const after = await link();
      expect(after).toMatchObject({ waitingOnNat: "merge PR #31", version: before.version + 1 });
      expect(after.waitingOnNatSince!.getTime()).toBeGreaterThan(markedAt.getTime());
      expect(result).not.toHaveProperty("waitingOnNatNotice");
    });

    it("(f) two overlapping updates that change different link fields both survive", async () => {
      const first = await updateHeld(olderRun, { hubTaskIds: ["T-8200"] });
      const second = await updateHeld(newerRun, { officeTaskId: "OT-7" });
      await second.finish();
      await first.finish();
      expect(await link()).toMatchObject({
        hubTaskIds: ["T-8200"],
        officeTaskId: "OT-7",
        waitingOnNat: "plan PR #31",
        waitingOnNatSince: markedAt,
        version: 3,
      });
    });
  });

  describe("reversed: the save commits before the clear, and the clear wins", () => {
    it("(a) a notes-only update, then an owner clear", async () => {
      await updateNow(olderRun, { notes: "drafted the outline" });
      await ownerClear();
      expect(await link()).toMatchObject({
        waitingOnNat: null,
        version: 3,
        lastClearedReason: "plan PR #31",
      });
      expect((await item()).notes).toBe("drafted the outline");
      expect(await systemRows()).toHaveLength(1);
    });

    it("(b) a notes-only update, then the bot's own clear", async () => {
      await updateNow(olderRun, { notes: "drafted the outline" });
      await botClear();
      expect(await link()).toMatchObject({ waitingOnNat: null, lastClearedReason: "plan PR #31" });
    });

    it("(c) a hub-task-only update, then a clear", async () => {
      await updateNow(olderRun, { hubTaskIds: ["T-8200"] });
      await ownerClear();
      expect(await link()).toMatchObject({ hubTaskIds: ["T-8200"], waitingOnNat: null });
    });

    it("(d) a re-set with the same text, then a clear", async () => {
      const result = await updateNow(olderRun, { waitingOnNat: "plan PR #31" });
      expect(result).not.toHaveProperty("waitingOnNatNotice");
      expect((await link()).waitingOnNatSince).toEqual(markedAt);
      await ownerClear();
      expect(await link()).toMatchObject({ waitingOnNat: null, lastClearedReason: "plan PR #31" });
    });

    it("(e) a re-set with different text, then a clear of that new mark", async () => {
      await updateNow(olderRun, { waitingOnNat: "merge PR #31" });
      await ownerClear();
      expect(await link()).toMatchObject({
        waitingOnNat: null,
        lastClearedReason: "merge PR #31",
      });
    });

    it("(f) two updates of different link fields in the other order both survive", async () => {
      const first = await updateHeld(olderRun, { hubTaskIds: ["T-8200"] });
      const second = await updateHeld(newerRun, { officeTaskId: "OT-7" });
      await first.finish();
      await second.finish();
      expect(await link()).toMatchObject({
        hubTaskIds: ["T-8200"],
        officeTaskId: "OT-7",
        waitingOnNat: "plan PR #31",
        version: 3,
      });
    });
  });

  it("a run that started after the clear may set the same reason again", async () => {
    await ownerClear();
    const result = await updateNow(newerRun, { waitingOnNat: "plan PR #31" });
    expect(result).not.toHaveProperty("waitingOnNatNotice");
    const marked = await link();
    expect(marked.waitingOnNat).toBe("plan PR #31");
    expect(marked.waitingOnNatSince!.getTime()).toBeGreaterThan(markedAt.getTime());
  });
});
