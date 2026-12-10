import {
  forkFocusBoardEnabled,
  forkMcpClientSetupEnabled,
  readHubObserverConfig,
} from "@rakazo/core/fork";

/**
 * The fork's settings, kept out of the upstream env schema (docs/plans/focus-board.md):
 *
 * - `FORK_FOCUS_BOARD=on` turns on the Focus board; unset means upstream behaviour. Not a secret.
 * - `HUB_OBSERVER_URL`, `HUB_OBSERVER_TOKEN` and `HUB_OBSERVER_WEBHOOK_SECRET` turn on hub status
 *   ingest (part 3). All optional: without the URL and token, hub chips say "unknown"; without the
 *   secret, the push route is not mounted and only the poll runs. The token and the secret are
 *   secrets: they live in the server's `.env` only and are never logged.
 * - `FORK_MCP_CLIENT_SETUP=on` lets `add_mcp_server` take a public OAuth client ID and the MCP
 *   approval card ask for one; unset means upstream behaviour. Not a secret.
 */
export function readForkEnv(source: Readonly<Record<string, string | undefined>> = process.env) {
  const hub = readHubObserverConfig(source);
  return {
    focusBoard: forkFocusBoardEnabled(source),
    mcpClientSetup: forkMcpClientSetupEnabled(source),
    hubPush: hub.enabled && hub.config.webhookSecret !== null,
  };
}
