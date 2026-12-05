import type { ConnectorTool } from "@rakazo/adapter-kit";
import { forkFocusBoardEnabled } from "@rakazo/core/fork";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { withGoalLinkProperties } from "./goals/fork-goal-links.tool-definition.js";
import {
  wrapScratchpadAdd,
  wrapScratchpadList,
  wrapScratchpadUpdate,
} from "./goals/goal-link-tools.js";

type Env = Readonly<Record<string, string | undefined>>;

/** The built-in tool list, with the fork's extra parameters when the Focus board is on. */
export function forkExtendToolDefinitions(
  tools: ConnectorTool[],
  env: Env = process.env,
): ConnectorTool[] {
  if (!forkFocusBoardEnabled(env)) return tools;
  return tools.map(withGoalLinkProperties);
}

const HANDLER_WRAPPERS: Record<string, (upstream: ToolHandler) => ToolHandler> = {
  scratchpad_add: wrapScratchpadAdd,
  scratchpad_update: wrapScratchpadUpdate,
  scratchpad_list: wrapScratchpadList,
};

/**
 * Wraps upstream handlers in the built-in dispatch map with the fork's, in place, when the Focus
 * board is on. In place so the upstream map stays the one constant every lookup reads.
 */
export function forkWrapToolHandlers(
  handlers: Map<string, ToolHandler>,
  env: Env = process.env,
): void {
  if (!forkFocusBoardEnabled(env)) return;
  for (const [name, wrap] of Object.entries(HANDLER_WRAPPERS)) {
    const upstream = handlers.get(name);
    if (upstream) handlers.set(name, wrap(upstream));
  }
}
