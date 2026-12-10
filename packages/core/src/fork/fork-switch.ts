/** The fork's Focus board switch. Unset (or anything but `on`) keeps upstream behaviour. */
export const FORK_FOCUS_BOARD_ENV = "FORK_FOCUS_BOARD";

export function forkFocusBoardEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[FORK_FOCUS_BOARD_ENV]?.trim().toLowerCase() === "on";
}

/**
 * The fork's MCP client ID setup switch: `add_mcp_server` takes a pre-registered public OAuth
 * client ID, and the approval card asks for one when sign-in needs it. Unset keeps upstream.
 */
export const FORK_MCP_CLIENT_SETUP_ENV = "FORK_MCP_CLIENT_SETUP";

export function forkMcpClientSetupEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[FORK_MCP_CLIENT_SETUP_ENV]?.trim().toLowerCase() === "on";
}
