-- Fork: focus board (docs/plans/focus-board.md). Additive: a new table the previous release
-- never reads. No upstream table changes.
CREATE TABLE "fork_goal_links" (
  "itemId" TEXT NOT NULL PRIMARY KEY
    REFERENCES "scratchpad_items"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "botId" TEXT NOT NULL,
  "hubTaskIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "officeTaskId" TEXT,
  "officeTaskUrl" TEXT,
  "nudgePaused" BOOLEAN NOT NULL DEFAULT false,
  "lastRunId" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "fork_goal_links_spaceId_botId_idx" ON "fork_goal_links"("spaceId", "botId");

ALTER TABLE "fork_goal_links" ENABLE ROW LEVEL SECURITY;
CREATE POLICY fork_goal_links_tenant ON "fork_goal_links"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY fork_goal_links_system ON "fork_goal_links"
  USING ((SELECT app_rls_bypass()));
