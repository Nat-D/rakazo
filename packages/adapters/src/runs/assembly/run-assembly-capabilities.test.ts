import { describe, expect, it, vi } from "vitest";
import { selectRunTools } from "./run-assembly-capabilities.js";

/** A bot's run with every tool family it can have: built-ins, fleet tools and connector tools. */
function selection(enabledBuiltinTools: unknown) {
  const bot = {
    id: "bot-intake",
    userId: "user-1",
    disabledBuiltinTools: [],
    enabledBuiltinTools,
    fleetManagement: true,
    crossSpaceCommunication: false,
  };
  const run = {
    id: "run-1",
    spaceId: "space-1",
    userId: "user-1",
    trigger: "webhook",
    clientNonce: null,
  };
  const deps = {
    phoneCallsEnabled: false,
    prisma: {
      bot: {
        findMany: vi.fn(async () => [{ id: "bot-chief", name: "Chief", description: "" }]),
      },
      chatGroup: { findMany: vi.fn(async () => []) },
      userVoiceCredential: { findFirst: vi.fn(async () => null) },
      externalEffect: { findMany: vi.fn(async () => []) },
    },
  };
  const connectorTool = (name: string) => ({
    name,
    description: "",
    inputSchema: { type: "object" },
    route: { connectorId: "remote", resourceId: "server-1", toolName: name },
  });
  return selectRunTools(
    { contextStrategy: "current" } as never,
    { deps, run, runId: run.id } as never,
    {
      saved: {},
      records: {
        bot,
        conversationRun: false,
        nonOwnerChatRun: false,
        sourceBlocks: [],
        task: { prompt: "A webhook delivery" },
        conversationThread: { groupId: null, externalConversationId: null },
        ticketBoardEnabled: true,
        ownerComputerRoutine: false,
      },
      connected: { connectedPlugins: [] },
      turnContext: {
        discovered: [connectorTool("read_inbox"), connectorTool("test_only_tool")],
        groupReplyOptional: false,
        history: [],
        semanticMemoryEnabled: true,
      },
      capabilities: {
        disabledBuiltinTools: new Set<string>(),
        graphicalToolsAllowed: true,
        hasMessagingIdentity: false,
        ownerStartedRun: false,
        pageBrowserAllowed: true,
        sourceMessage: null,
      },
      media: {},
    } as never,
  );
}

describe("selectRunTools with a tool allow-list", () => {
  it("offers every family when the bot has no list", async () => {
    const names = (await selection(null)).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["message_bot", "list_fleet", "test_only_tool"]));
  });

  it("offers exactly the listed tool, whatever other families the run would have", async () => {
    const selected = await selection(["message_bot"]);
    expect(selected.tools.map((tool) => tool.name)).toEqual(["message_bot"]);
    expect([...selected.connectorTools.keys()]).toEqual([]);
  });

  it("offers a listed connector tool and no unlisted one", async () => {
    const selected = await selection(["message_bot", "read_inbox"]);
    expect(selected.tools.map((tool) => tool.name).sort()).toEqual(["message_bot", "read_inbox"]);
    expect([...selected.connectorTools.keys()]).toEqual(["read_inbox"]);
  });
});
