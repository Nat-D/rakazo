/**
 * Tools that write a value read from a secret source into another bot. They ask the owner in every
 * approval mode, Never ask included, and no Always allow rule or approval model passes them.
 */
export const OWNER_CARD_EVERY_MODE_TOOLS: ReadonlySet<string> = new Set([
  "set_child_webhook_secret",
  "wire_child_mcp_server",
]);

export function toolAsksInEveryMode(toolName: string): boolean {
  return OWNER_CARD_EVERY_MODE_TOOLS.has(toolName);
}
