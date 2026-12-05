import { call, implement, os } from "@orpc/server";
import { appContract } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterContext } from "../routes/context.js";
import { forkRoutes, forkWrapMemoryRoutes } from "./fork-routes.js";

const ON = { FORK_FOCUS_BOARD: "on" };

function memoryRoutes() {
  const handler = vi.fn(async () => ({ ok: true as const }));
  const procedure = () => os.$context<{ actor: { spaceId: string } }>().handler(handler);
  return {
    handler,
    routes: {
      memory: { list: procedure() },
      scratchpad: {
        list: procedure(),
        create: procedure(),
        update: procedure(),
        remove: procedure(),
      },
    },
  };
}

describe("forkWrapMemoryRoutes", () => {
  it("returns the upstream routes untouched with the switch off", () => {
    const { routes } = memoryRoutes();
    expect(forkWrapMemoryRoutes(routes, { deps: {} }, {})).toBe(routes);
  });

  it("runs the upstream scratchpad write, then signals a goals change, with the switch on", async () => {
    const { routes, handler } = memoryRoutes();
    const events = { publishSpaceChange: vi.fn(async () => undefined) };
    const wrapped = forkWrapMemoryRoutes(routes, { deps: { events } }, ON);
    expect(wrapped.scratchpad.list).toBe(routes.scratchpad.list);
    expect(wrapped.memory).toBe(routes.memory);
    const result = await call(wrapped.scratchpad.update, undefined, {
      context: { actor: { spaceId: "s" } },
    });
    expect(result).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledOnce();
    expect(events.publishSpaceChange).toHaveBeenCalledWith("s", "goals");
  });

  function ownerWithAutoNudge(autoNudge: boolean) {
    return {
      bot: { findUnique: vi.fn(async () => ({ userId: "owner" })) },
      forkGoalUserSettings: { findUnique: vi.fn(async () => ({ autoNudge })) },
    } as unknown as PrismaClient;
  }

  it("moves the item's bot's nudge check after a scratchpad write", async () => {
    const { routes, handler } = memoryRoutes();
    handler.mockResolvedValueOnce({ botId: "b" } as never);
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const prisma = ownerWithAutoNudge(true);
    const wrapped = forkWrapMemoryRoutes(routes, { deps: { jobs, prisma } }, ON);
    await call(wrapped.scratchpad.update, undefined, { context: { actor: { spaceId: "s" } } });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "fork.goal-nudge-check",
        payload: { botId: "b" },
        replaceKey: "fork.goal-nudge-check:b",
      }),
    );
  });

  it("schedules no nudge check after a write while the bot owner's auto-nudge is off", async () => {
    const { routes, handler } = memoryRoutes();
    handler.mockResolvedValueOnce({ botId: "b" } as never);
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const wrapped = forkWrapMemoryRoutes(
      routes,
      { deps: { jobs, prisma: ownerWithAutoNudge(false) } },
      ON,
    );
    await call(wrapped.scratchpad.update, undefined, { context: { actor: { spaceId: "s" } } });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("forkRoutes", () => {
  const actor = { spaceId: "s", userId: "u", email: "u@rakazo.test", isDeploymentOwner: false };
  const authed = implement(appContract).$context<{ actor: typeof actor }>();
  const prisma = { bot: { findMany: vi.fn(async () => []) } };
  const ctx = { deps: { prisma }, authed } as unknown as Pick<RouterContext, "deps" | "authed">;

  it("answers the summary with enabled false and refuses the rest with the switch off", async () => {
    const routes = forkRoutes(ctx, {});
    await expect(call(routes.goals.summary, undefined, { context: { actor } })).resolves.toEqual({
      enabled: false,
      bots: [],
    });
    await expect(call(routes.goals.list, {}, { context: { actor } })).rejects.toThrow("Not found");
    await expect(
      call(routes.goals.setNudgePaused, { itemId: "i", paused: true }, { context: { actor } }),
    ).rejects.toThrow("Not found");
    await expect(call(routes.goals.nudge, { itemId: "i" }, { context: { actor } })).rejects.toThrow(
      "Not found",
    );
    await expect(
      call(routes.goals.nudgeSettings, undefined, { context: { actor } }),
    ).rejects.toThrow("Not found");
    await expect(
      call(routes.goals.clearWaitingOnNat, { itemId: "i" }, { context: { actor } }),
    ).rejects.toThrow("Not found");
    expect(prisma.bot.findMany).not.toHaveBeenCalled();
  });

  it("refuses to nudge an item outside the caller's Space", async () => {
    const scoped = {
      deps: { prisma: { scratchpadItem: { findFirst: vi.fn(async () => null) } }, jobs: {} },
      authed,
    } as unknown as Pick<RouterContext, "deps" | "authed">;
    const routes = forkRoutes(scoped, ON);
    await expect(call(routes.goals.nudge, { itemId: "i" }, { context: { actor } })).rejects.toThrow(
      "Goal not found",
    );
  });

  it("reads the board of the caller's Space with the switch on", async () => {
    const routes = forkRoutes(ctx, ON);
    await expect(call(routes.goals.summary, undefined, { context: { actor } })).resolves.toEqual({
      enabled: true,
      bots: [],
    });
    expect(prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ spaceId: "s" }) }),
    );
  });

  describe("hub status", () => {
    const HUB = {
      ...ON,
      HUB_OBSERVER_URL: "https://hub.example.test",
      HUB_OBSERVER_TOKEN: "hubobs_fake-token-for-tests-only-000",
    };
    const board = () => {
      const hubRows = vi.fn(async () => [
        {
          spaceId: "s",
          taskId: "T-1",
          state: "running",
          runningSessions: 1,
          url: "https://hub.example.test/s/1",
        },
      ]);
      const none = { findMany: vi.fn(async () => []) };
      const db = {
        bot: { findMany: vi.fn(async () => [{ id: "b" }]) },
        scratchpadItem: {
          findMany: vi.fn(async () => [
            {
              id: "i",
              botId: "b",
              title: "Goal",
              notes: "",
              status: "open",
              updatedAt: new Date(),
            },
          ]),
        },
        forkGoalLink: {
          findMany: vi.fn(async () => [
            { itemId: "i", hubTaskIds: ["T-1"], nudgePaused: false, lastRunId: null },
          ]),
        },
        run: none,
        routine: none,
        forkHubTaskStatus: { findMany: hubRows },
        forkHubObserverState: { findUnique: async () => null },
        forkGoalUserSettings: { findUnique: async () => null },
        forkGoalNudge: none,
        message: { findFirst: async () => null },
      };
      const routes = forkRoutes(
        { deps: { prisma: db }, authed } as unknown as Pick<RouterContext, "deps" | "authed">,
        HUB,
      );
      return { routes, hubRows, db };
    };

    it("reads cached hub status into the board when the hub observer is configured", async () => {
      const { routes } = board();
      const { goals } = await call(routes.goals.list, {}, { context: { actor } });
      expect(goals[0]).toMatchObject({
        status: "moving",
        hubTasks: [{ id: "T-1", state: "running", url: "https://hub.example.test/s/1" }],
      });
    });

    it("keeps the bot names the shared read returns out of the board's output", async () => {
      const { routes } = board();
      const output = await call(routes.goals.list, {}, { context: { actor } });
      expect(Object.keys(output).sort()).toEqual(["botRows", "goals", "stallMinutes"]);
    });

    it("leaves every hub task unknown, as before, when the hub observer is not configured", async () => {
      const { db, hubRows } = board();
      const routes = forkRoutes(
        { deps: { prisma: db }, authed } as unknown as Pick<RouterContext, "deps" | "authed">,
        ON,
      );
      const { goals } = await call(routes.goals.list, {}, { context: { actor } });
      expect(goals[0]?.hubTasks).toMatchObject([{ id: "T-1", state: "unknown" }]);
      expect(hubRows).not.toHaveBeenCalled();
    });
  });

  describe("bot ownership", () => {
    // `actor` is "u"; another member of the same Space owns "theirs".
    const owned = (owner: string) => {
      const db = {
        scratchpadItem: {
          findFirst: vi.fn(async () => ({ botId: "b", bot: { userId: owner } })),
        },
        bot: {
          findFirst: vi.fn(async () => ({ id: "b", userId: owner })),
          // The nudge's own state read: a bot without a chat is never nudged.
          findUnique: vi.fn(async () => null),
        },
        deploymentSettings: { findUnique: vi.fn(async () => null) },
        forkGoalNudge: { findMany: vi.fn(async () => []) },
        forkGoalBotSettings: { upsert: vi.fn(async () => ({})) },
      };
      const jobs = { enqueue: vi.fn(async () => undefined) };
      const routes = forkRoutes(
        { deps: { prisma: db, jobs }, authed } as unknown as Pick<RouterContext, "deps" | "authed">,
        ON,
      );
      return { routes, db, jobs };
    };
    const forbidden = { kind: "FORBIDDEN", code: "goal_nudge_not_owner" };

    it("refuses another member's bot a nudge, before reading its state", async () => {
      const { routes, db, jobs } = owned("theirs");
      await expect(
        call(routes.goals.nudge, { itemId: "i" }, { context: { actor } }),
      ).rejects.toMatchObject(forbidden);
      expect(db.bot.findUnique).not.toHaveBeenCalled();
      expect(jobs.enqueue).not.toHaveBeenCalled();
    });

    it("lets the owner's nudge through to the bot's nudge state", async () => {
      const { routes, db } = owned("u");
      // Past the owner check, the bot's own state decides; here it has no chat.
      await expect(
        call(routes.goals.nudge, { itemId: "i" }, { context: { actor } }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      expect(db.bot.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "b" } }),
      );
    });

    it("refuses another member's goal Not waiting on me, before any write", async () => {
      const { routes, db } = owned("theirs");
      const transaction = vi.fn();
      Object.assign(db, { $transaction: transaction });
      await expect(
        call(routes.goals.clearWaitingOnNat, { itemId: "i" }, { context: { actor } }),
      ).rejects.toMatchObject(forbidden);
      expect(transaction).not.toHaveBeenCalled();
    });

    it("refuses another member's goal its nudge history", async () => {
      const { routes, db } = owned("theirs");
      await expect(
        call(routes.goals.nudgeHistory, { itemId: "i" }, { context: { actor } }),
      ).rejects.toMatchObject(forbidden);
      expect(db.forkGoalNudge.findMany).not.toHaveBeenCalled();
    });

    it("shows the owner their goal's nudge history", async () => {
      const { routes } = owned("u");
      await expect(
        call(routes.goals.nudgeHistory, { itemId: "i" }, { context: { actor } }),
      ).resolves.toEqual([]);
    });

    it("refuses to pause or resume another member's bot", async () => {
      const { routes, db, jobs } = owned("theirs");
      await expect(
        call(
          routes.goals.setBotAutoNudge,
          { botId: "b", autoNudge: false },
          { context: { actor } },
        ),
      ).rejects.toMatchObject(forbidden);
      expect(db.forkGoalBotSettings.upsert).not.toHaveBeenCalled();
      expect(jobs.enqueue).not.toHaveBeenCalled();
    });

    it("pauses the owner's own bot", async () => {
      const { routes, db } = owned("u");
      await expect(
        call(
          routes.goals.setBotAutoNudge,
          { botId: "b", autoNudge: false },
          { context: { actor } },
        ),
      ).resolves.toEqual({ ok: true });
      expect(db.forkGoalBotSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { autoNudge: false } }),
      );
    });

    it("refuses to pause nudges on another member's goal", async () => {
      const { routes } = owned("theirs");
      await expect(
        call(routes.goals.setNudgePaused, { itemId: "i", paused: true }, { context: { actor } }),
      ).rejects.toMatchObject(forbidden);
    });
  });
});
