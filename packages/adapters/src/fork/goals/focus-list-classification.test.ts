import {
  outsideRunToolRequiresApproval,
  toolRequiresApproval,
  toolResultTaintsRun,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { forkExtendToolDefinitions } from "../fork-tool-extensions.js";

describe("focus_list under upstream's classification", () => {
  const [tool] = forkExtendToolDefinitions([], { FORK_FOCUS_BOARD: "on" });

  it("needs no approval in the owner's runs, as a built-in", () => {
    expect(tool?.name).toBe("focus_list");
    expect(toolRequiresApproval("focus_list", false)).toBe(false);
    expect(outsideRunToolRequiresApproval("user", "focus_list")).toBe(false);
  });

  it("asks first in a webhook-started run, by upstream's default", () => {
    expect(outsideRunToolRequiresApproval("webhook", "focus_list")).toBe(true);
  });

  it("taints the run, because its result is other bots' text", () => {
    expect(toolResultTaintsRun("focus_list")).toBe(true);
  });
});
