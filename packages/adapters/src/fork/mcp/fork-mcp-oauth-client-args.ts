import { forkMcpClientSetupEnabled } from "@rakazo/core/fork";
import type { ToolHandler } from "../../runs/tools/run-tool-gate.js";

type Env = Readonly<Record<string, string | undefined>>;

export const MAX_MCP_OAUTH_CLIENT_ID_LENGTH = 256;
/** The same cap the Settings form's scope field has. */
export const MAX_MCP_OAUTH_SCOPE_LENGTH = 2000;

/** Names a model might use for a client secret. A secret only ever comes from the user. */
const SECRET_ARGS = ["oauth_client_secret", "client_secret", "oauthClientSecret", "clientSecret"];

export type McpToolOAuthClient = { clientId: string; scope?: string };

/**
 * The pre-registered public OAuth client `add_mcp_server` was given, if any. `client` is
 * undefined when no client ID was given; a scope without a client ID is ignored.
 */
export function parseMcpToolOAuthClient(
  args: Record<string, unknown>,
): { client?: McpToolOAuthClient } | { error: string } {
  if (SECRET_ARGS.some((name) => args[name] !== undefined && args[name] !== "")) {
    return {
      error:
        "add_mcp_server never takes an OAuth client secret. Leave it out: the user enters a secret on the approval card or in Settings if the server needs one.",
    };
  }
  const raw = args.oauth_client_id;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { error: "oauth_client_id must be a string." };
  const clientId = raw.trim();
  if (!clientId) return {};
  if (clientId.length > MAX_MCP_OAUTH_CLIENT_ID_LENGTH) {
    return {
      error: `oauth_client_id is longer than ${MAX_MCP_OAUTH_CLIENT_ID_LENGTH} characters. Use the client ID exactly as the provider gave it.`,
    };
  }
  if (/\s/.test(clientId)) return { error: "oauth_client_id cannot contain spaces." };
  const rawScope = args.oauth_scope;
  if (rawScope !== undefined && rawScope !== null && typeof rawScope !== "string") {
    return { error: "oauth_scope must be a string of space-separated scopes." };
  }
  const scope = rawScope?.trim().replace(/\s+/g, " ") ?? "";
  if (scope.length > MAX_MCP_OAUTH_SCOPE_LENGTH) {
    return { error: `oauth_scope is longer than ${MAX_MCP_OAUTH_SCOPE_LENGTH} characters.` };
  }
  return { client: scope ? { clientId, scope } : { clientId } };
}

/**
 * The OAuth client the server `add_mcp_server` creates stores, for upstream's credential blob.
 * Null while the switch is off, so upstream stores what it always did.
 */
export function forkMcpToolOAuthClient(
  args: Record<string, unknown>,
  env: Env = process.env,
): McpToolOAuthClient | null {
  if (!forkMcpClientSetupEnabled(env)) return null;
  const parsed = parseMcpToolOAuthClient(args);
  return "client" in parsed ? (parsed.client ?? null) : null;
}

/** Refuses a client secret or a malformed client ID before upstream creates anything. */
export function wrapAddMcpServer(upstream: ToolHandler): ToolHandler {
  return async (ctx, call) => {
    const parsed = parseMcpToolOAuthClient(call.args);
    if ("error" in parsed) return call.finish({ error: parsed.error });
    return upstream(ctx, call);
  };
}
