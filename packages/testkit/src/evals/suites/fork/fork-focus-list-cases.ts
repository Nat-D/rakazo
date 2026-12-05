import type { ToolChoiceCase } from "../tool-choice.js";

/**
 * Fork cases for the read-only Focus board tool (docs/plans/focus-board.md, part 5). `focus_list`
 * exists only with FORK_FOCUS_BOARD=on, so run the suite with it set to judge these.
 */
export const FORK_FOCUS_LIST_CASES: ToolChoiceCase[] = [
  {
    id: "fork-focus-list-stuck-goals",
    area: "fork-focus-list",
    kind: "guard",
    purpose: "Read the space's Focus board to see stuck goals across bots, instead of guessing.",
    teammates: [
      { name: "Billing", description: "Runs the billing exports." },
      { name: "Docs", description: "Keeps the help center up to date." },
    ],
    prompt: "Which of our bots' goals are stuck right now?",
    expect: { order: ["find_tool", "focus_list"] },
  },
];
