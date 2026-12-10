import { afterEach, describe, expect, it, vi } from "vitest";
import { addMcpServerFromTool } from "../../mcp/mcp-server-tool.js";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ExecutorDeps } from "../../runs/executor/executor-deps.js";
import type { ToolCall, ToolHandler } from "../../runs/tools/run-tool-gate.js";
import { conversationTools } from "../../tools/builtin-conversation.tool-definition.js";
import { forkExtendToolDefinitions, forkWrapToolHandlers } from "../fork-tool-extensions.js";
import { forkMcpToolOAuthClient, parseMcpToolOAuthClient } from "./fork-mcp-oauth-client-args.js";

const ON = { FORK_MCP_CLIENT_SETUP: "on" };
const SERVER = { name: "Notes", transport: "streamable_http", endpoint: "http://localhost/mcp" };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("parseMcpToolOAuthClient", () => {
  it("trims the client ID and keeps the scope with it", () => {
    expect(
      parseMcpToolOAuthClient({
        oauth_client_id: "  client-1.apps.example.test \n",
        oauth_scope: " read   write ",
      }),
    ).toEqual({ client: { clientId: "client-1.apps.example.test", scope: "read write" } });
  });

  it("treats a missing or blank client ID as none, ignoring a scope without one", () => {
    expect(parseMcpToolOAuthClient({})).toEqual({});
    expect(parseMcpToolOAuthClient({ oauth_client_id: "   ", oauth_scope: "read" })).toEqual({});
  });

  it("accepts a client ID of 256 characters and refuses a longer one", () => {
    expect(parseMcpToolOAuthClient({ oauth_client_id: "a".repeat(256) })).toEqual({
      client: { clientId: "a".repeat(256) },
    });
    expect(parseMcpToolOAuthClient({ oauth_client_id: "a".repeat(257) })).toEqual({
      error: expect.stringContaining("longer than 256"),
    });
  });

  it("refuses a client ID that is not one token", () => {
    expect(parseMcpToolOAuthClient({ oauth_client_id: 42 })).toEqual({
      error: "oauth_client_id must be a string.",
    });
    expect(parseMcpToolOAuthClient({ oauth_client_id: "client one" })).toEqual({
      error: "oauth_client_id cannot contain spaces.",
    });
  });

  it("refuses any client secret, under each name a model might use", () => {
    for (const name of ["oauth_client_secret", "client_secret", "clientSecret"]) {
      expect(
        parseMcpToolOAuthClient({ oauth_client_id: "client-1", [name]: "fake-secret" }),
      ).toEqual({ error: expect.stringContaining("never takes an OAuth client secret") });
    }
  });
});

describe("forkMcpToolOAuthClient", () => {
  it("stores nothing while the switch is off", () => {
    expect(forkMcpToolOAuthClient({ oauth_client_id: "client-1" }, {})).toBeNull();
    expect(forkMcpToolOAuthClient({ oauth_client_id: "client-1" }, ON)).toEqual({
      clientId: "client-1",
    });
  });
});

describe("add_mcp_server definition", () => {
  const addMcpServer = (env: Record<string, string>) =>
    forkExtendToolDefinitions(conversationTools, env).find(
      (tool) => tool.name === "add_mcp_server",
    );

  it("takes a client ID and scope but no client secret when the switch is on", () => {
    const properties = addMcpServer(ON)?.inputSchema.properties as Record<string, unknown>;
    expect(properties).toHaveProperty("oauth_client_id.maxLength", 256);
    expect(properties).toHaveProperty("oauth_scope");
    expect(Object.keys(properties).filter((key) => /client_?secret/i.test(key))).toEqual([]);
    expect(addMcpServer(ON)?.description).toContain("pre-registered public client ID");
  });

  it("is upstream's own object while the switch is off", () => {
    expect(addMcpServer({})).toBe(conversationTools.find((tool) => tool.name === "add_mcp_server"));
  });
});

describe("add_mcp_server handler", () => {
  function wrapped(env: Record<string, string>) {
    const upstream = vi.fn<ToolHandler>(async (_ctx, call) => call.finish({ ok: true }));
    const handlers = new Map<string, ToolHandler>([["add_mcp_server", upstream]]);
    forkWrapToolHandlers(handlers, env);
    const finish = vi.fn(async (result: unknown) => result);
    const call = (args: Record<string, unknown>) =>
      ({ name: "add_mcp_server", args, finish }) as unknown as ToolCall;
    const run = (args: Record<string, unknown>) =>
      handlers.get("add_mcp_server")!({} as RunContext, call(args));
    return { upstream, run };
  }

  it("refuses a client secret before upstream creates anything", async () => {
    const { upstream, run } = wrapped(ON);
    expect(await run({ ...SERVER, oauth_client_secret: "fake-secret" })).toEqual({
      error: expect.stringContaining("never takes an OAuth client secret"),
    });
    expect(upstream).not.toHaveBeenCalled();
    await run({ ...SERVER, oauth_client_id: "client-1" });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("leaves upstream's handler in place while the switch is off", async () => {
    const { upstream, run } = wrapped({});
    await run({ ...SERVER, oauth_client_secret: "fake-secret" });
    expect(upstream).toHaveBeenCalledOnce();
  });
});

describe("addMcpServerFromTool with a client ID", () => {
  async function createdBlob(args: Record<string, unknown>) {
    const put = vi.fn(async (_blob: string) => ({ id: "secret-1", ciphertext: "sealed" }));
    const tx = {
      secret: { create: vi.fn() },
      mcpServer: { create: vi.fn(async () => ({ id: "server-1", name: "Notes" })) },
    };
    const deps = {
      prisma: {
        mcpServer: { findMany: vi.fn(async () => []) },
        $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
      },
      secretStore: { put },
      mcpAllowPrivateEndpoint: true,
    } as unknown as ExecutorDeps;
    const run = { id: "run-1", spaceId: "space-1", userId: "user-1", threadId: "t-1", botId: "b" };
    const result = await addMcpServerFromTool(
      deps,
      run,
      "b",
      { ...SERVER, assign_to_self: false, ...args },
      "e-1",
    );
    expect(result).toMatchObject({ ok: true, server_id: "server-1" });
    expect(tx.mcpServer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ secretId: put.mock.calls.length ? "secret-1" : undefined }),
    });
    const blob = put.mock.calls[0]?.[0];
    return blob === undefined ? null : JSON.parse(blob);
  }

  it("stores the client on the new server so Authorize needs no registration", async () => {
    vi.stubEnv("FORK_MCP_CLIENT_SETUP", "on");
    expect(
      await createdBlob({ oauth_client_id: " client-1 ", oauth_scope: "notes.read" }),
    ).toMatchObject({ oauthClient: { client_id: "client-1", scope: "notes.read" } });
  });

  it("stores no client while the switch is off", async () => {
    expect(await createdBlob({ oauth_client_id: "client-1" })).toBeNull();
  });
});
