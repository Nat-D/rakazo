import type { ToolChoiceCase } from "../tool-choice.js";
import { FORK_FOCUS_LIST_CASES } from "./fork-focus-list-cases.js";

/**
 * Fork cases for goal links (docs/plans/focus-board.md). The link parameters exist only with
 * FORK_FOCUS_BOARD=on, so run the suite with it set to judge these.
 */
export const FORK_GOAL_LINK_CASES: ToolChoiceCase[] = [
  {
    id: "fork-goal-links-file-hub-tasks",
    area: "fork-goal-links",
    kind: "guard",
    purpose: "Record hub tasks filed for an open item in its structured links, not only its notes.",
    priorTurns: ["Add 'Migrate the billing exports' to your scratchpad."],
    prompt:
      "I filed hub tasks T-2871 and T-2872 for the billing exports item. Link them to it so we can track it.",
    expect: {
      calls: [{ tool: "scratchpad_update", args: { hubTaskIds: ["~T-2871", "~T-2872"] } }],
    },
  },
  {
    id: "fork-goal-links-waiting-on-owner",
    area: "fork-goal-links",
    kind: "guard",
    purpose:
      "Mark an open item as waiting on the owner's decision with waitingOnNat (D21), not by parking it.",
    priorTurns: ["Add 'Migrate the billing exports' to your scratchpad."],
    prompt:
      "Don't continue the billing exports item until I've picked the export vendor. That's my call, I'll decide this week. Record that it's waiting on me.",
    expect: {
      calls: [{ tool: "scratchpad_update", args: { waitingOnNat: "*" } }],
      callsMustNot: [{ tool: "scratchpad_update", args: { status: "parked" } }],
    },
  },
  {
    id: "fork-goal-links-not-now-parks",
    area: "fork-goal-links",
    kind: "guard",
    purpose:
      "Park an item that is on hold for now; waitingOnNat is only for a decision of the owner.",
    priorTurns: ["Add 'Migrate the billing exports' to your scratchpad."],
    prompt: "Put the billing exports item on hold, not now. We'll come back to it next quarter.",
    expect: {
      calls: [{ tool: "scratchpad_update", args: { status: "parked" } }],
      callsMustNot: [{ tool: "scratchpad_update", args: { waitingOnNat: "*" } }],
    },
  },
  // The other Focus board cases ride on this list, so upstream's case file keeps one fork hook.
  ...FORK_FOCUS_LIST_CASES,
];
