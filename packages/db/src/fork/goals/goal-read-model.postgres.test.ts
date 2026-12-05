import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../database/client.js";
import { createDb } from "../../database/client.js";
import { runAsSystem } from "../../database/row-security.js";
import { goalBoardSummary, readGoalBoard, setGoalNudgePaused } from "./goal-read-model.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

/** Counts the statements the pool sends, so a test can tell bounded reads from one per goal. */
function countQueries(pool: Pool) {
  const counter = { count: 0 };
  const original = pool.query.bind(pool);
  pool.query = ((...args: unknown[]) => {
    counter.count += 1;
    return (original as (...args: unknown[]) => unknown)(...args);
  }) as Pool["query"];
  return counter;
}

describePostgres("fork goal read model (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `goal-board-org-${suffix}`,
    spaceId: `goal-board-space-${suffix}`,
    otherSpaceId: `goal-board-space-2-${suffix}`,
    userId: `goal-board-user-${suffix}`,
    botId: `goal-board-bot-${suffix}`,
    helperBotId: `goal-board-helper-${suffix}`,
    otherBotId: `goal-board-other-${suffix}`,
    archivedBotId: `goal-board-archived-${suffix}`,
  };
  const now = new Date();
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let queries: { count: number };
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  let messageSeq = 0;

  async function botWithThread(botId: string, spaceId: string) {
    await prisma.bot.create({
      data: { id: botId, spaceId, userId: ids.userId, name: botId, color: "#000" },
    });
    const thread = await prisma.thread.create({
      data: { id: `${botId}-thread`, spaceId, botId, userId: ids.userId },
    });
    await prisma.task.create({
      data: {
        id: `${botId}-task`,
        spaceId,
        botId,
        threadId: thread.id,
        userId: ids.userId,
        prompt: "test",
        status: "completed",
      },
    });
  }

  function run(
    id: string,
    fields: { status: string; trigger?: string; completedAt?: Date; botId?: string } & Record<
      string,
      unknown
    >,
  ) {
    const botId = fields.botId ?? ids.botId;
    return prisma.run.create({
      data: {
        trigger: "user",
        ...fields,
        id,
        spaceId: ids.spaceId,
        botId,
        threadId: `${botId}-thread`,
        taskId: `${botId}-task`,
        userId: ids.userId,
      },
    });
  }

  async function goal(
    id: string,
    fields: { status?: string; notes?: string; lastRunId?: string; hubTaskIds?: string[] } = {},
  ) {
    await prisma.scratchpadItem.create({
      data: {
        id,
        spaceId: ids.spaceId,
        botId: ids.botId,
        userId: ids.userId,
        title: id,
        status: fields.status ?? "open",
        notes: fields.notes ?? "",
        updatedAt: hoursAgo(10),
      },
    });
    if (fields.lastRunId || fields.hubTaskIds)
      await prisma.forkGoalLink.create({
        data: {
          itemId: id,
          spaceId: ids.spaceId,
          botId: ids.botId,
          hubTaskIds: fields.hubTaskIds ?? [],
          lastRunId: fields.lastRunId ?? null,
        },
      });
  }

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    queries = countQueries(db.pool);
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
      await botWithThread(ids.botId, ids.spaceId);
      await botWithThread(ids.helperBotId, ids.spaceId);
      await botWithThread(ids.otherBotId, ids.otherSpaceId);

      await run(`waiting-${suffix}`, { status: "waiting_input" });
      await goal(`needs-run-${suffix}`, { lastRunId: `waiting-${suffix}` });

      await run(`asked-${suffix}`, { status: "completed", completedAt: hoursAgo(5) });
      await prisma.message.create({
        data: {
          threadId: `${ids.botId}-thread`,
          seq: messageSeq++,
          role: "bot",
          botId: ids.botId,
          runId: `asked-${suffix}`,
          blocks: [{ kind: "ask", text: "Which one?", status: "pending" }],
        },
      });
      await goal(`needs-ask-${suffix}`, { lastRunId: `asked-${suffix}` });

      await run(`answered-${suffix}`, { status: "completed", completedAt: hoursAgo(4) });
      await prisma.message.create({
        data: {
          threadId: `${ids.botId}-thread`,
          seq: messageSeq++,
          role: "bot",
          botId: ids.botId,
          runId: `answered-${suffix}`,
          blocks: [
            { kind: "ask", text: "Which one?", status: "answered", answer: "A" },
            { kind: "text", text: "Filed T-2872, will continue." },
          ],
        },
      });
      await goal(`stalled-${suffix}`, { lastRunId: `answered-${suffix}` });

      const routine = await prisma.routine.create({
        data: {
          spaceId: ids.spaceId,
          botId: ids.botId,
          userId: ids.userId,
          name: "Follow up",
          prompt: "Continue",
          crons: ["@once"],
          active: true,
          nextRunAt: new Date(now.getTime() + 3_600_000),
        },
      });
      await goal(`waiting-follow-up-${suffix}`, { notes: `follow-up ${routine.id}` });

      await run(`delegating-${suffix}`, { status: "completed", completedAt: hoursAgo(1) });
      await run(`delegated-${suffix}`, {
        status: "running",
        trigger: "bot_message",
        botId: ids.helperBotId,
        delegatedFromRunId: `delegating-${suffix}`,
      });
      await goal(`waiting-bot-${suffix}`, { lastRunId: `delegating-${suffix}` });

      await run(`working-${suffix}`, { status: "running" });
      await goal(`moving-${suffix}`, { lastRunId: `working-${suffix}` });

      await goal(`parked-${suffix}`, { status: "parked" });
      await goal(`unknown-hub-${suffix}`, { hubTaskIds: ["T-2872"] });
      await goal(`done-${suffix}`, { status: "done" });

      // Goals the Space's board must never show: another Space's, and an archived bot's.
      await botWithThread(ids.archivedBotId, ids.spaceId);
      await prisma.bot.update({ where: { id: ids.archivedBotId }, data: { archivedAt: now } });
      for (const [botId, spaceId] of [
        [ids.otherBotId, ids.otherSpaceId],
        [ids.archivedBotId, ids.spaceId],
      ] as const)
        await prisma.scratchpadItem.create({
          data: { id: `hidden-${botId}`, spaceId, botId, userId: ids.userId, title: "Hidden" },
        });

      // Active work that touched no goal.
      await run(`loose-${suffix}`, { status: "running" });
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

  it("gives each open or parked goal its status, worst first", async () => {
    const board = await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    expect(board.goals.map((goal) => [goal.itemId.replace(`-${suffix}`, ""), goal.status])).toEqual(
      [
        ["needs-run", "needs_you"],
        ["needs-ask", "needs_you"],
        ["unknown-hub", "stalled"],
        ["stalled", "stalled"],
        ["waiting-follow-up", "waiting"],
        ["waiting-bot", "waiting"],
        ["moving", "moving"],
        ["parked", "parked"],
      ],
    );
    const unknown = board.goals.find((goal) => goal.itemId === `unknown-hub-${suffix}`);
    expect(unknown).toMatchObject({
      nudgeOff: "unknown_hub_ids",
      hubTasks: [{ id: "T-2872", state: "unknown", fromNotes: false, url: null }],
    });
    // A plain reply after an answered card is progress, not a wait (D7).
    const stalled = board.goals.find((goal) => goal.itemId === `stalled-${suffix}`);
    expect(stalled?.lastProgressAt).toBe(hoursAgo(4).toISOString());
    expect(board.botRows).toHaveLength(2);
    expect(board.botRows).toEqual(
      expect.arrayContaining([
        { botId: ids.botId, status: "moving", reason: "working_no_goal" },
        { botId: ids.helperBotId, status: "moving", reason: "working_no_goal" },
      ]),
    );
  });

  it("reads only one bot's goals when asked", async () => {
    const board = await system(() =>
      readGoalBoard(prisma, { spaceId: ids.spaceId, botId: ids.helperBotId, now }),
    );
    expect(board.goals).toEqual([]);
    expect(board.botRows.map((row) => row.botId)).toEqual([ids.helperBotId]);
  });

  it("never returns another Space's or an archived bot's goals, even asked by their id", async () => {
    const hidden = [`hidden-${ids.otherBotId}`, `hidden-${ids.archivedBotId}`];
    const board = await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    for (const itemId of hidden)
      expect(board.goals.map((goal) => goal.itemId)).not.toContain(itemId);
    for (const botId of [ids.otherBotId, ids.archivedBotId]) {
      const narrowed = await system(() =>
        readGoalBoard(prisma, { spaceId: ids.spaceId, botId, now }),
      );
      expect(narrowed).toMatchObject({ goals: [], botRows: [], bots: [] });
    }
  });

  it("names the Space's bots from the bot query it already makes", async () => {
    const board = await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    expect(board.bots).toHaveLength(2);
    expect(board.bots).toEqual(
      expect.arrayContaining([
        { id: ids.botId, name: ids.botId },
        { id: ids.helperBotId, name: ids.helperBotId },
      ]),
    );
  });

  it("makes the same number of queries however many goals there are", async () => {
    const before = queries.count;
    await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    const few = queries.count - before;
    await system(async () => {
      for (let index = 0; index < 40; index += 1)
        await goal(`bulk-${index}-${suffix}`, { lastRunId: `answered-${suffix}` });
    });
    const start = queries.count;
    await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    expect(queries.count - start).toBe(few);
    await system(() =>
      prisma.scratchpadItem.deleteMany({ where: { id: { startsWith: "bulk-" } } }),
    );
  });

  it("summarizes each bot's open goals and bot-level rows for the badge", async () => {
    const board = await system(() => readGoalBoard(prisma, { spaceId: ids.spaceId, now }));
    const summary = goalBoardSummary(board);
    const main = summary.find((bot) => bot.botId === ids.botId);
    expect(main?.marks.map((mark) => mark.status).sort()).toEqual(
      [
        "needs_you",
        "needs_you",
        "stalled",
        "stalled",
        "waiting",
        "waiting",
        "moving",
        "moving",
      ].sort(),
    );
  });

  it("sets a goal's nudge pause, and refuses an item from another Space", async () => {
    await system(async () => {
      expect(
        await setGoalNudgePaused(prisma, {
          spaceId: ids.spaceId,
          itemId: `parked-${suffix}`,
          paused: true,
        }),
      ).toEqual({ botId: expect.any(String) });
      expect(
        await prisma.forkGoalLink.findUnique({ where: { itemId: `parked-${suffix}` } }),
      ).toMatchObject({ nudgePaused: true, hubTaskIds: [], lastRunId: null });
      expect(
        await setGoalNudgePaused(prisma, {
          spaceId: ids.otherSpaceId,
          itemId: `stalled-${suffix}`,
          paused: true,
        }),
      ).toBeNull();
    });
  });
});
