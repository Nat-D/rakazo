import { waitingOnNatClearedNotice } from "@rakazo/contracts/fork";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../database/client.js";
import { createDb } from "../../database/client.js";
import { runAsSystem } from "../../database/row-security.js";
import { saveGoalLinkChange } from "./goal-links-repository.js";
import { readGoalBoard } from "./goal-read-model.js";
import { clearGoalWaitingOnNat } from "./goal-waiting-on-nat.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

// Fork only: D21, a bot's waiting-on-Nat mark (docs/plans/focus-board.md).
describePostgres("fork waiting-on-Nat mark (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `wait-org-${suffix}`,
    spaceId: `wait-space-${suffix}`,
    otherSpaceId: `wait-space-2-${suffix}`,
    userId: `wait-user-${suffix}`,
    botId: `wait-bot-${suffix}`,
    itemId: `wait-item-${suffix}`,
  };
  const threadId = `${ids.botId}-thread`;
  const since = new Date(Date.now() - 6 * 3_600_000);
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const mark = (waitingOnNat: string | null) =>
    saveGoalLinkChange(prisma, {
      itemId: ids.itemId,
      spaceId: ids.spaceId,
      botId: ids.botId,
      change: waitingOnNat ? { waitingOnNat } : {},
      lastRunId: "run-1",
      runStartedAt: since,
      now: since,
    });
  const systemRows = () =>
    prisma.message.findMany({ where: { threadId, role: "system" }, select: { blocks: true } });

  beforeAll(async () => {
    db = createDb(databaseUrl!);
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
      for (const spaceId of [ids.spaceId, ids.otherSpaceId])
        await prisma.space.create({
          data: { id: spaceId, organizationId: ids.organizationId, name: spaceId },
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

  it("stores the mark in the migrated columns and shows it on the board as Needs you", async () => {
    await system(() => mark("plan PR #31"));
    const board = await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId }));
    expect(board.goals).toMatchObject([
      {
        itemId: ids.itemId,
        status: "needs_you",
        reason: { kind: "waiting_on_nat" },
        waitingOnNat: { reason: "plan PR #31", since: since.toISOString() },
        nudge: { manual: "waiting_on_nat" },
      },
    ]);
  });

  it("clears the mark and posts a system row quoting the reason, without starting a run", async () => {
    await system(() => mark("plan PR #31"));
    const cleared = await system(() =>
      clearGoalWaitingOnNat(prisma, { spaceId: ids.spaceId, itemId: ids.itemId }),
    );
    expect(cleared).toMatchObject({ botId: ids.botId, threadId, seq: expect.any(Number) });
    const link = await system(() =>
      prisma.forkGoalLink.findUnique({ where: { itemId: ids.itemId } }),
    );
    expect(link).toMatchObject({ waitingOnNat: null, waitingOnNatSince: null });
    expect(await system(systemRows)).toEqual([
      { blocks: [{ kind: "meta", text: waitingOnNatClearedNotice(ids.itemId, "plan PR #31") }] },
    ]);
    expect(await system(() => prisma.run.count({ where: { botId: ids.botId } }))).toBe(0);
  });

  it("records the cleared reason and time and bumps the version with the notice", async () => {
    await system(() => mark("plan PR #31"));
    const before = await system(() =>
      prisma.forkGoalLink.findUniqueOrThrow({ where: { itemId: ids.itemId } }),
    );
    const startedAt = new Date();
    await system(() => clearGoalWaitingOnNat(prisma, { spaceId: ids.spaceId, itemId: ids.itemId }));
    const after = await system(() =>
      prisma.forkGoalLink.findUniqueOrThrow({ where: { itemId: ids.itemId } }),
    );
    expect(after).toMatchObject({ lastClearedReason: "plan PR #31", version: before.version + 1 });
    expect(after.lastClearedAt!.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(await system(systemRows)).toHaveLength(1);
  });

  it("leaves the mark, the version and the cleared fields alone when the notice fails", async () => {
    await system(() => mark("plan PR #31"));
    const before = await system(() =>
      prisma.forkGoalLink.findUniqueOrThrow({ where: { itemId: ids.itemId } }),
    );
    const failingNotice = new Proxy(prisma, {
      get(target, key) {
        if (key !== "$transaction") return Reflect.get(target, key, target);
        return (work: (tx: unknown) => Promise<unknown>, options: unknown) =>
          target.$transaction(
            (tx) =>
              work(
                new Proxy(tx, {
                  get: (inner, name) => {
                    if (name === "message") throw new Error("notice failed");
                    return Reflect.get(inner, name, inner);
                  },
                }),
              ),
            options as never,
          );
      },
    });
    await expect(
      system(() =>
        clearGoalWaitingOnNat(failingNotice, { spaceId: ids.spaceId, itemId: ids.itemId }),
      ),
    ).rejects.toThrow("notice failed");
    expect(
      await system(() => prisma.forkGoalLink.findUniqueOrThrow({ where: { itemId: ids.itemId } })),
    ).toMatchObject({
      waitingOnNat: "plan PR #31",
      version: before.version,
      lastClearedReason: null,
      lastClearedAt: null,
    });
  });

  it("posts nothing for a goal without a mark", async () => {
    await system(() => mark(null));
    const cleared = await system(() =>
      clearGoalWaitingOnNat(prisma, { spaceId: ids.spaceId, itemId: ids.itemId }),
    );
    expect(cleared).toMatchObject({ seq: null });
    expect(await system(systemRows)).toEqual([]);
  });

  it("refuses an item from another Space", async () => {
    await system(() => mark("plan PR #31"));
    expect(
      await system(() =>
        clearGoalWaitingOnNat(prisma, { spaceId: ids.otherSpaceId, itemId: ids.itemId }),
      ),
    ).toBeNull();
  });
});
