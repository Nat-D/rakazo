import { describe, expect, it } from "vitest";
import { agentConnectionTools } from "../../tools/builtin.tool-definition.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  filterToolsToAllowList,
  selectBuiltinToolsForRun,
  unavailableBuiltinToolReasons,
} from "./run-tool-selection.js";

const none: { name: string }[] = [];
const knownBuiltins = new Set([
  ...BUILTIN_AGENT_TOOL_NAMES,
  ...agentConnectionTools.map((tool) => tool.name),
]);

describe("unavailableBuiltinToolReasons", () => {
  it("explains a group thread's missing message_bot and points to handoff_to_bot", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: "g", trigger: "user" }, [
      { name: "handoff_to_bot" },
    ]);

    expect(reasons.message_bot).toBe(
      "message_bot is not available in group threads. Use handoff_to_bot with the group_id and the member's bot_id instead.",
    );
  });

  it("does not point to handoff_to_bot when the run was not offered it", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: "g", trigger: "user" }, none);

    expect(reasons.message_bot).toBe("message_bot is not available in group threads.");
  });

  it("explains a creation intro's missing tools and keeps ask_user and update_bot out of it", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: null, trigger: "created" }, none);

    expect(reasons.message_user).toBe(
      "message_user is not available until the user says what this bot is for. Use ask_user.",
    );
    expect(reasons).not.toHaveProperty("ask_user");
    expect(reasons).not.toHaveProperty("update_bot");
  });

  it("explains a background run's dropped messaging and media tools", () => {
    const reasons = unavailableBuiltinToolReasons({ groupId: null, trigger: "tickets" }, [
      { name: "ticket_comment" },
    ]);

    expect(reasons.message_bot).toBe(
      "message_bot is not available in a background run. Report through ticket_comment instead.",
    );
    expect(reasons.message_agent).toBe(
      "message_agent is not available in a background run. Report through ticket_comment instead.",
    );
    expect(reasons.generate_image).toBe(
      "generate_image is not available in a background run. Report through ticket_comment instead.",
    );
  });

  it("does not point to ticket_comment when the background run was not offered it", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "tickets", disabledBuiltinTools: ["ticket_comment"] },
      none,
    );

    expect(reasons.message_bot).toBe("message_bot is not available in a background run.");
    expect(reasons.message_agent).toBe("message_agent is not available in a background run.");
    expect(reasons.ticket_comment).toBe("ticket_comment is turned off for this bot.");
  });

  it("explains routine-hidden schedule_update without masking disabled or offered tools", () => {
    const routineReasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "routine" },
      none,
    );

    expect(routineReasons.schedule_update).toBe(
      "schedule_update is not available in routine runs.",
    );
    expect(routineReasons).not.toHaveProperty("schedule_create");
    expect(routineReasons).not.toHaveProperty("schedule_list");
    expect(routineReasons).not.toHaveProperty("schedule_cancel");

    const disabledInRoutine = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "routine", disabledBuiltinTools: ["schedule_update"] },
      none,
    );
    expect(disabledInRoutine.schedule_update).toBe("schedule_update is turned off for this bot.");

    const offeredInRoutine = unavailableBuiltinToolReasons({ groupId: null, trigger: "routine" }, [
      { name: "schedule_update" },
    ]);
    expect(offeredInRoutine).not.toHaveProperty("schedule_update");
  });

  it("explains a tool the bot turned off", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "user", disabledBuiltinTools: ["message_user"] },
      none,
    );

    expect(reasons.message_user).toBe("message_user is turned off for this bot.");
  });

  it("gives a creation intro's disabled tool the creation reason first", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: null, trigger: "created", disabledBuiltinTools: ["message_user"] },
      none,
    );

    expect(reasons.message_user).toBe(
      "message_user is not available until the user says what this bot is for. Use ask_user.",
    );
  });

  it("gives no reason to a tool that was offered", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: "g", trigger: "tickets", disabledBuiltinTools: ["message_user"] },
      [{ name: "message_bot" }, { name: "message_user" }],
    );

    expect(reasons).not.toHaveProperty("message_bot");
    expect(reasons).not.toHaveProperty("message_user");
  });

  it("gives no reason to a name that is not a built-in", () => {
    const reasons = unavailableBuiltinToolReasons(
      { groupId: "g", trigger: "tickets", disabledBuiltinTools: ["not_a_tool"] },
      none,
    );

    expect(reasons).not.toHaveProperty("not_a_tool");
    for (const name of Object.keys(reasons)) expect(knownBuiltins.has(name)).toBe(true);
  });
});

describe("selectBuiltinToolsForRun", () => {
  const shellFor = (graphicalToolsAllowed: boolean, pageBrowserAllowed: boolean) =>
    selectBuiltinToolsForRun({
      graphicalToolsAllowed,
      pageBrowserAllowed,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
    }).find((tool) => tool.name === "shell")?.description;

  it("points the shell at a screen tool the run was offered", () => {
    expect(shellFor(true, true)).toContain("call computer_observe to open it");
    expect(shellFor(false, true)).toContain("call browser_snapshot,");
    expect(shellFor(false, false)).not.toContain("open a display");
  });
});

describe("filterToolsToAllowList", () => {
  const offered = () =>
    selectBuiltinToolsForRun({
      graphicalToolsAllowed: true,
      pageBrowserAllowed: true,
      groupId: null,
      trigger: "webhook",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
      hasTeammates: true,
    });

  it("offers exactly the listed tool, though many more are available", () => {
    const tools = offered();
    expect(tools.length).toBeGreaterThan(5);
    expect(tools.map((tool) => tool.name)).toContain("message_bot");
    expect(filterToolsToAllowList(tools, ["message_bot"]).map((tool) => tool.name)).toEqual([
      "message_bot",
    ]);
  });

  it("keeps a tool added to the registry later off until it is listed", () => {
    const later = { name: "brand_new_tool_added_upstream" };
    const tools = [...offered(), later];
    expect(filterToolsToAllowList(tools, ["message_bot"]).map((tool) => tool.name)).toEqual([
      "message_bot",
    ]);
    expect(filterToolsToAllowList(tools, ["message_bot", later.name])).toContain(later);
  });

  it("filters connector and other families by name too", () => {
    const connector = [{ name: "gmail_send" }, { name: "message_bot" }];
    expect(filterToolsToAllowList(connector, ["message_bot"])).toEqual([{ name: "message_bot" }]);
  });

  it("keeps every tool when no list is stored", () => {
    const tools = offered();
    expect(filterToolsToAllowList(tools, null)).toEqual(tools);
    expect(filterToolsToAllowList(tools, undefined)).toEqual(tools);
  });

  it("offers nothing for an empty list or a damaged value", () => {
    const tools = offered();
    expect(filterToolsToAllowList(tools, [])).toEqual([]);
    expect(filterToolsToAllowList(tools, "message_bot")).toEqual([]);
    expect(filterToolsToAllowList(tools, [1, "message_bot"])).toEqual([]);
  });
});
