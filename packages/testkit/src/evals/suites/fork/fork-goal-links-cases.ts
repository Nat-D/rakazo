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
  // The other Focus board cases ride on this list, so upstream's case file keeps one fork hook.
  ...FORK_FOCUS_LIST_CASES,
];
