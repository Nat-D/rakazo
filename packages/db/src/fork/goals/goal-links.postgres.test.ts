import type { ForkGoalLinkExportRecord } from "@rakazo/contracts/fork";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../database/client.js";
import { createDb } from "../../database/client.js";
import { runAsSystem } from "../../database/row-security.js";
import { exportForkGoalLinks, importForkGoalLink, saveGoalLinks } from "./goal-links-repository.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("fork goal links (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `goal-links-org-${suffix}`,
    spaceId: `goal-links-space-${suffix}`,
    otherSpaceId: `goal-links-space-2-${suffix}`,
    userId: `goal-links-user-${suffix}`,
    botId: `goal-links-bot-${suffix}`,
  };
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const item = (id: string) =>
    prisma.scratchpadItem.create({
      data: { id, spaceId: ids.spaceId, botId: ids.botId, userId: ids.userId, title: id },
    });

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
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await system(async () => {
      await prisma.organization.deleteMany({ where: { id: ids.organizationId } });
      await prisma.user.deleteMany({ where: { id: ids.userId } });
    });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("exports links without the last run or the waiting-on-Nat mark and imports them onto the new item", async () => {
    vi.stubEnv("FORK_FOCUS_BOARD", "on");
    await system(async () => {
      await item(`source-${suffix}`);
      await item(`target-${suffix}`);
      await saveGoalLinks(prisma, {
        itemId: `source-${suffix}`,
        spaceId: ids.spaceId,
        botId: ids.botId,
        links: {
          hubTaskIds: ["T-1"],
          officeTaskId: "OT-1",
          officeTaskUrl: null,
          waitingOnNat: "plan PR #31",
          waitingOnNatSince: new Date(),
        },
        lastRunId: "run-1",
      });
      await prisma.forkGoalLink.update({
        where: { itemId: `source-${suffix}` },
        data: { nudgePaused: true },
      });
      const records: ForkGoalLinkExportRecord[] = [];
      for await (const record of exportForkGoalLinks(prisma, ids.spaceId, [`source-${suffix}`]))
        records.push(record);
      expect(records).toEqual([
        {
          type: "fork_goal_link",
          itemId: `source-${suffix}`,
          hubTaskIds: ["T-1"],
          officeTaskId: "OT-1",
          officeTaskUrl: null,
          nudgePaused: true,
        },
      ]);
      await importForkGoalLink(prisma, ids.spaceId, `target-${suffix}`, records[0]!);
      expect(
        await prisma.forkGoalLink.findUnique({ where: { itemId: `target-${suffix}` } }),
      ).toMatchObject({
        botId: ids.botId,
        hubTaskIds: ["T-1"],
        nudgePaused: true,
        lastRunId: null,
        waitingOnNat: null,
      });
    });
  });

  it("skips an imported record whose item is not in the Space", async () => {
    await system(async () => {
      await item(`elsewhere-${suffix}`);
      await importForkGoalLink(prisma, ids.otherSpaceId, `elsewhere-${suffix}`, {
        type: "fork_goal_link",
        itemId: "source",
        hubTaskIds: [],
        officeTaskId: null,
        officeTaskUrl: null,
        nudgePaused: false,
      });
      expect(
        await prisma.forkGoalLink.findUnique({ where: { itemId: `elsewhere-${suffix}` } }),
      ).toBeNull();
    });
  });

  it("removes an item's links with the item", async () => {
    await system(async () => {
      await item(`deleted-${suffix}`);
      await saveGoalLinks(prisma, {
        itemId: `deleted-${suffix}`,
        spaceId: ids.spaceId,
        botId: ids.botId,
        links: {
          hubTaskIds: [],
          officeTaskId: null,
          officeTaskUrl: null,
          waitingOnNat: null,
          waitingOnNatSince: null,
        },
        lastRunId: "run-1",
      });
      await prisma.scratchpadItem.delete({ where: { id: `deleted-${suffix}` } });
      expect(
        await prisma.forkGoalLink.findUnique({ where: { itemId: `deleted-${suffix}` } }),
      ).toBeNull();
    });
  });
});
