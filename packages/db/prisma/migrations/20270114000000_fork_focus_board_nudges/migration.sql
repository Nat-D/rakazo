-- Fork: focus board, nudges (docs/plans/focus-board.md, part 4). Additive: three new tables the
-- previous release never reads. No upstream table changes.
CREATE TABLE "fork_goal_nudges" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "itemId" TEXT NOT NULL
    REFERENCES "scratchpad_items"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "runId" TEXT,
  "messageId" TEXT,
  "actorUserId" TEXT,
  "stalledSince" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "fork_goal_nudges_itemId_createdAt_idx" ON "fork_goal_nudges"("itemId", "createdAt");
CREATE INDEX "fork_goal_nudges_botId_createdAt_idx" ON "fork_goal_nudges"("botId", "createdAt");
CREATE INDEX "fork_goal_nudges_userId_createdAt_idx" ON "fork_goal_nudges"("userId", "createdAt");

ALTER TABLE "fork_goal_nudges" ENABLE ROW LEVEL SECURITY;
CREATE POLICY fork_goal_nudges_tenant ON "fork_goal_nudges"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY fork_goal_nudges_system ON "fork_goal_nudges"
  USING ((SELECT app_rls_bypass()));

CREATE TABLE "fork_goal_bot_settings" (
  "botId" TEXT NOT NULL PRIMARY KEY
    REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "autoNudge" BOOLEAN NOT NULL DEFAULT true,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

ALTER TABLE "fork_goal_bot_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY fork_goal_bot_settings_tenant ON "fork_goal_bot_settings"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY fork_goal_bot_settings_system ON "fork_goal_bot_settings"
  USING ((SELECT app_rls_bypass()));

-- Keyed by person, like "user": read and written only for the signed-in user's own id.
CREATE TABLE "fork_goal_user_settings" (
  "userId" TEXT NOT NULL PRIMARY KEY
    REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "autoNudge" BOOLEAN NOT NULL DEFAULT false,
  "nudgePausedUntil" TIMESTAMP(3),
  "stallMinutes" INTEGER NOT NULL DEFAULT 120
    CHECK ("stallMinutes" BETWEEN 30 AND 1440),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
