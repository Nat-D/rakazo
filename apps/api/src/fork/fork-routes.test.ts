import { call, implement, os } from "@orpc/server";
import { appContract } from "@rakazo/contracts";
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
    expect(prisma.bot.findMany).not.toHaveBeenCalled();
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
});
