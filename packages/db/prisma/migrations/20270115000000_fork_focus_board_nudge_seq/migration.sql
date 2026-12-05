-- Fork: focus board, nudges (docs/plans/focus-board.md, part 4). A per-goal send counter that never
-- goes down, so nudge nonces stay unique after old nudge records are pruned. Additive and
-- defaulted on the fork's own table; no upstream table changes.
ALTER TABLE "fork_goal_links" ADD COLUMN "nudgeSeq" INTEGER NOT NULL DEFAULT 0;
