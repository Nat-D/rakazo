import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nudgeGoalByHand } from "./goal-nudge.js";
import { NotBotOwnerError } from "./goal-owner.js";

const postgres = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

postgres("manual goal nudge ownership (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `nudge-owner-org-${suffix}`,
    spaceId: `nudge-owner-space-${suffix}`,
    ownerId: `nudge-owner-${suffix}`,
    memberId: `nudge-member-${suffix}`,
    botId: `nudge-owner-bot-${suffix}`,
    itemId: `nudge-owner-item-${suffix}`,
  };
  const threadId = `${ids.botId}-thread`;
  let db: ReturnType<typeof createDb>;
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const nudgeAs = (userId: string) => {
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const deps = {
      prisma: db.prisma,
      jobs,
      billingEnabled: false,
      env: { FORK_FOCUS_BOARD: "on" },
    };
    return {
      jobs,
      sent: runAsTenant({ spaceId: ids.spaceId, userId }, () =>
        nudgeGoalByHand(deps, { spaceId: ids.spaceId, itemId: ids.itemId, actorUserId: userId }),
      ),
    };
  };
  const nudgeRuns = () =>
    system(() =>
      db.prisma.run.findMany({
        where: { botId: ids.botId, trigger: "goal_nudge" },
        select: { userId: true },
      }),
    );

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    const { prisma } = db;
    await system(async () => {
      const createdAt = new Date();
      for (const userId of [ids.ownerId, ids.memberId])
        await prisma.user.create({
          data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
        });
      await prisma.organization.create({
        data: { id: ids.organizationId, name: "Org", slug: ids.organizationId, createdAt },
      });
      await prisma.space.create({
        data: { id: ids.spaceId, organizationId: ids.organizationId, name: ids.spaceId },
      });
      for (const userId of [ids.ownerId, ids.memberId]) {
        await prisma.member.create({
          data: {
            id: `${userId}-member`,
            organizationId: ids.organizationId,
            userId,
            role: userId === ids.ownerId ? "owner" : "member",
            createdAt,
          },
        });
        await prisma.spaceMember.create({
          data: {
            id: `${userId}-space-member`,
            spaceId: ids.spaceId,
            organizationId: ids.organizationId,
            userId,
            createdAt,
          },
        });
      }
      await prisma.bot.create({
        data: {
          id: ids.botId,
          spaceId: ids.spaceId,
          userId: ids.ownerId,
          name: "Owned",
          color: "#000",
        },
      });
      await prisma.thread.create({
        data: { id: threadId, spaceId: ids.spaceId, botId: ids.botId, userId: ids.ownerId },
      });
      // Any member may add a goal to any bot of the Space; the member adds this one.
      await prisma.scratchpadItem.create({
        data: {
          id: ids.itemId,
          spaceId: ids.spaceId,
          botId: ids.botId,
          userId: ids.memberId,
          title: "Goal",
          status: "open",
          updatedAt: new Date(createdAt.getTime() - 3 * 3_600_000),
        },
      });
    });
  });

  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await db.prisma.organization.deleteMany({ where: { id: ids.organizationId } });
      await db.prisma.user.deleteMany({ where: { id: { in: [ids.ownerId, ids.memberId] } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("refuses another member of the Space a nudge on the owner's bot, sending nothing", async () => {
    const { sent, jobs } = nudgeAs(ids.memberId);
    await expect(sent).rejects.toBeInstanceOf(NotBotOwnerError);
    expect(await nudgeRuns()).toEqual([]);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("sends the owner's nudge as a run of the owner", async () => {
    const { sent, jobs } = nudgeAs(ids.ownerId);
    await expect(sent).resolves.toBeUndefined();
    expect(await nudgeRuns()).toEqual([{ userId: ids.ownerId }]);
    expect(jobs.enqueue).toHaveBeenCalled();
  });
});
