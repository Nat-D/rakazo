-- Fork: focus board, D21 (docs/plans/focus-board.md). A bot's own mark that a goal waits on Nat's
-- decision, and since when. Additive and nullable on the fork's own table; the previous release
-- never reads these columns. No upstream table changes.
ALTER TABLE "fork_goal_links" ADD COLUMN "waitingOnNat" TEXT;
ALTER TABLE "fork_goal_links" ADD COLUMN "waitingOnNatSince" TIMESTAMP(3);
