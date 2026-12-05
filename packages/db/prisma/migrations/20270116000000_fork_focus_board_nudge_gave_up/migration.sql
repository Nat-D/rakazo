-- Fork: focus board, nudges (docs/plans/focus-board.md, part 4). When automatic nudges gave up on a
-- goal, kept on the goal so the give-up outlives the nudge records it was counted from. Additive
-- and nullable on the fork's own table; no upstream table changes.
ALTER TABLE "fork_goal_links" ADD COLUMN "nudgeGaveUpAt" TIMESTAMP(3);
