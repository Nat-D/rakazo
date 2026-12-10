import type { ConnectorTool } from "@rakazo/adapter-kit";
import { forkFocusBoardEnabled, forkMcpClientSetupEnabled } from "@rakazo/core/fork";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { focusListHandler } from "./goals/focus-list-tool.js";
import { FOCUS_LIST_TOOL, focusListTool } from "./goals/fork-focus-list.tool-definition.js";
import { withGoalLinkProperties } from "./goals/fork-goal-links.tool-definition.js";
import {
  wrapScratchpadAdd,
  wrapScratchpadList,
  wrapScratchpadUpdate,
} from "./goals/goal-link-tools.js";
import { withMcpOAuthClientProperties } from "./mcp/fork-mcp-oauth-client.tool-definition.js";
import { wrapAddMcpServer } from "./mcp/fork-mcp-oauth-client-args.js";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The built-in tool list, with `add_mcp_server`'s OAuth client ID when MCP client setup is on, and
 * the fork's extra parameters and its read-only `focus_list` tool when the Focus board is on.
 * `focus_list` is not a core tool, so it stays behind `find_tool`.
 */
export function forkExtendToolDefinitions(
  tools: ConnectorTool[],
  env: Env = process.env,
): ConnectorTool[] {
  const extended = forkMcpClientSetupEnabled(env) ? tools.map(withMcpOAuthClientProperties) : tools;
  if (!forkFocusBoardEnabled(env)) return extended;
  return [...extended.map(withGoalLinkProperties), focusListTool];
}

const HANDLER_WRAPPERS: Record<string, (upstream: ToolHandler) => ToolHandler> = {
  scratchpad_add: wrapScratchpadAdd,
  scratchpad_update: wrapScratchpadUpdate,
  scratchpad_list: wrapScratchpadList,
};

/**
 * Wraps upstream handlers in the built-in dispatch map with the fork's, and adds the fork's own
 * tools, in place, each behind its switch. In place so the upstream map stays the one constant
 * every lookup reads.
 */
export function forkWrapToolHandlers(
  handlers: Map<string, ToolHandler>,
  env: Env = process.env,
): void {
  const addMcpServer = handlers.get("add_mcp_server");
  if (forkMcpClientSetupEnabled(env) && addMcpServer)
    handlers.set("add_mcp_server", wrapAddMcpServer(addMcpServer));
  if (!forkFocusBoardEnabled(env)) return;
  for (const [name, wrap] of Object.entries(HANDLER_WRAPPERS)) {
    const upstream = handlers.get(name);
    if (upstream) handlers.set(name, wrap(upstream));
  }
  handlers.set(FOCUS_LIST_TOOL, focusListHandler(env));
}
