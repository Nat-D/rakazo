import { call, os } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import { forkWrapMemoryRoutes } from "./fork-routes.js";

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
    expect(forkWrapMemoryRoutes(routes, {})).toBe(routes);
  });

  it("runs the upstream scratchpad write and returns its result with the switch on", async () => {
    const { routes, handler } = memoryRoutes();
    const wrapped = forkWrapMemoryRoutes(routes, ON);
    expect(wrapped.scratchpad.list).toBe(routes.scratchpad.list);
    expect(wrapped.memory).toBe(routes.memory);
    const result = await call(wrapped.scratchpad.update, undefined, {
      context: { actor: { spaceId: "s" } },
    });
    expect(result).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledOnce();
  });
});
