/**
 * The run trigger a goal nudge starts (docs/plans/focus-board.md, "4. Nudges"). It is not
 * owner-started and no person waits on it, so its prompt is never read as the owner's words.
 */
export const GOAL_NUDGE_TRIGGER = "goal_nudge";

/** Fork run triggers, spread into the closed `RUN_TRIGGERS` list. */
export const FORK_RUN_TRIGGERS = [GOAL_NUDGE_TRIGGER] as const;
