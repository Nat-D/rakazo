-- Fork: focus board, stale-write fix (docs/plans/focus-board-v2-chief-triage.md, PR 0). A link
-- version that every link save and every clear bumps, and the last cleared reason and time, so an
-- older bot update never restores a cleared mark. Additive on the fork's own table; the previous
-- release never reads these columns. No upstream table changes.
ALTER TABLE "fork_goal_links" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "fork_goal_links" ADD COLUMN "lastClearedReason" TEXT;
ALTER TABLE "fork_goal_links" ADD COLUMN "lastClearedAt" TIMESTAMP(3);
