import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import type * as Extensions from "@rakazo/adapters/fork";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handlers = Parameters<typeof Extensions.forkWrapToolHandlers>[0];

const SCRATCHPAD_TOOLS = ["scratchpad_add", "scratchpad_update", "scratchpad_list"];

/** What the two fork hooks were given and what they left, as the adapters loaded. */
let seen: {
  tools?: { upstream: ConnectorTool[]; offered: ConnectorTool[] };
  handlers?: { upstream: Handlers; dispatched: Handlers };
} = {};
vi.mock(
  "../../../../packages/adapters/src/fork/fork-tool-extensions.js",
  async (importOriginal) => {
    const actual = await importOriginal<typeof Extensions>();
    return {
      ...actual,
      forkExtendToolDefinitions: (upstream: ConnectorTool[]) => {
        const offered = actual.forkExtendToolDefinitions(upstream);
        seen.tools = { upstream, offered };
        return offered;
      },
      forkWrapToolHandlers: (dispatched: Handlers) => {
        const upstream = new Map(dispatched);
        actual.forkWrapToolHandlers(dispatched);
        seen.handlers = { upstream, dispatched };
      },
    };
  },
);

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "rakazo-fork-env-order-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("RAKAZO_ENV_FILE", undefined);
  vi.stubEnv("FORK_FOCUS_BOARD", undefined);
  vi.resetModules();
  seen = {};
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Loads the adapters the way this entry does: its env loader first, the switch only in `.env`. */
async function loadLikeTheEntry(dotenv: string) {
  writeFileSync(path.join(root, ".env"), dotenv);
  await import("./fork-load-env-first.js");
  const { builtinAgentTools } = await import("@rakazo/adapters");
  const { tools, handlers } = seen;
  if (!tools || !handlers) throw new Error("the fork hooks did not run");
  expect(builtinAgentTools).toBe(tools.offered);
  return {
    tools,
    handlers: SCRATCHPAD_TOOLS.map((name) => ({
      upstream: handlers.upstream.get(name),
      dispatched: handlers.dispatched.get(name),
    })),
  };
}

describe("the Focus board switch set only in .env", () => {
  it("adds the goal-link parameters and wraps the scratchpad handlers when on", async () => {
    const { tools, handlers } = await loadLikeTheEntry("FORK_FOCUS_BOARD=on\n");
    const params = Object.fromEntries(
      tools.offered.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]),
    );
    expect(params.scratchpad_add).toEqual(expect.arrayContaining(["hubTaskIds", "officeTaskUrl"]));
    expect(params.scratchpad_update).toEqual(
      expect.arrayContaining(["hubTaskIds", "removeHubTaskIds", "officeTaskId"]),
    );
    for (const { upstream, dispatched } of handlers) {
      expect(upstream).toBeTypeOf("function");
      expect(dispatched).not.toBe(upstream);
    }
  });

  it("keeps upstream's schemas and handlers when unset", async () => {
    const { tools, handlers } = await loadLikeTheEntry("RAKAZO_UNRELATED=1\n");
    expect(tools.offered).toBe(tools.upstream);
    for (const { upstream, dispatched } of handlers) {
      expect(upstream).toBeTypeOf("function");
      expect(dispatched).toBe(upstream);
    }
  });
});
