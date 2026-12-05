import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as Extensions from "@rakazo/adapters/fork";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handlers = Parameters<typeof Extensions.forkWrapToolHandlers>[0];

/** The built-in dispatch map, as the adapters built it while they loaded. */
let dispatch: Handlers | undefined;
vi.mock(
  "../../../../packages/adapters/src/fork/fork-tool-extensions.js",
  async (importOriginal) => {
    const actual = await importOriginal<typeof Extensions>();
    return {
      ...actual,
      forkWrapToolHandlers: (handlers: Handlers) => {
        actual.forkWrapToolHandlers(handlers);
        dispatch = handlers;
      },
    };
  },
);

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "rakazo-focus-list-order-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("RAKAZO_ENV_FILE", undefined);
  vi.stubEnv("FORK_FOCUS_BOARD", undefined);
  vi.resetModules();
  dispatch = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Loads the adapters as the worker entry does (its env loader first, the switch only in `.env`),
 * and reports where `focus_list` ended up: offered (deferred behind find_tool), named a built-in
 * for the gate, and dispatched.
 */
async function loadLikeTheEntry(dotenv: string) {
  writeFileSync(path.join(root, ".env"), dotenv);
  await import("./fork-load-env-first.js");
  const { builtinAgentTools, partitionTools } = await import("@rakazo/adapters");
  const { BUILTIN_AGENT_TOOL_NAMES } = await import(
    "../../../../packages/adapters/src/runs/tools/run-tool-selection.js"
  );
  if (!dispatch) throw new Error("the fork handler hook did not run");
  return {
    deferred: partitionTools(builtinAgentTools).deferred.map((tool) => tool.name),
    builtin: BUILTIN_AGENT_TOOL_NAMES.has("focus_list"),
    handler: dispatch.get("focus_list"),
  };
}

const call = { name: "focus_list", args: {}, finish: async (result: unknown) => result };

describe("focus_list with the Focus board switch set only in .env", () => {
  it("is offered, gated as a built-in and dispatched when on", async () => {
    const loaded = await loadLikeTheEntry("FORK_FOCUS_BOARD=on\n");
    expect(loaded.deferred).toContain("focus_list");
    expect(loaded.builtin).toBe(true);
    expect(loaded.handler).toBeTypeOf("function");
  });

  it("is absent from the tools, the built-in names and dispatch when unset", async () => {
    const loaded = await loadLikeTheEntry("RAKAZO_UNRELATED=1\n");
    expect(loaded.deferred).not.toContain("focus_list");
    expect(loaded.builtin).toBe(false);
    expect(loaded.handler).toBeUndefined();
  });

  it("refuses at call time once the switch is off, even though it was on at load", async () => {
    const { handler } = await loadLikeTheEntry("FORK_FOCUS_BOARD=on\n");
    vi.stubEnv("FORK_FOCUS_BOARD", "off");
    await expect(handler!({} as never, call as never)).resolves.toEqual({
      error: "focus_list is not available.",
    });
  });
});
