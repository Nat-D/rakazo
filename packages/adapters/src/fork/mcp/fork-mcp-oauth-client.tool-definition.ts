import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  MAX_MCP_OAUTH_CLIENT_ID_LENGTH,
  MAX_MCP_OAUTH_SCOPE_LENGTH,
} from "./fork-mcp-oauth-client-args.js";

const ADDED_DESCRIPTION =
  " For a server without dynamic client registration that gives you a pre-registered public client ID, pass it as oauth_client_id so the user can authorize directly. Never pass a client secret: the user enters one on the card if needed.";

const ADDED_PROPERTIES = {
  oauth_client_id: {
    type: "string",
    maxLength: MAX_MCP_OAUTH_CLIENT_ID_LENGTH,
    description: "Pre-registered public OAuth client ID the server's provider gave you.",
  },
  oauth_scope: {
    type: "string",
    maxLength: MAX_MCP_OAUTH_SCOPE_LENGTH,
    description:
      "Space-separated OAuth scopes to request with oauth_client_id. Omit for the server's defaults.",
  },
};

/** A copy of `add_mcp_server` that takes a public OAuth client ID; the upstream object is not edited. */
export function withMcpOAuthClientProperties(tool: ConnectorTool): ConnectorTool {
  if (tool.name !== "add_mcp_server") return tool;
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  return {
    ...tool,
    description: `${tool.description}${ADDED_DESCRIPTION}`,
    inputSchema: { ...tool.inputSchema, properties: { ...properties, ...ADDED_PROPERTIES } },
  };
}
