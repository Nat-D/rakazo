-- Fork: focus board, hub status ingest (docs/plans/focus-board.md, part 3). Additive: two new
-- tables the previous release never reads. No upstream table changes.
CREATE TABLE "fork_hub_task_statuses" (
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "taskId" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "needsHuman" BOOLEAN NOT NULL DEFAULT false,
  "needsHumanReason" TEXT,
  "waitingOn" TEXT,
  "mergeDue" BOOLEAN NOT NULL DEFAULT false,
  "willStart" BOOLEAN NOT NULL DEFAULT false,
  "waitReason" TEXT,
  "waitUntil" TIMESTAMP(3),
  "runningSessions" INTEGER NOT NULL DEFAULT 0,
  "gateOk" BOOLEAN,
  "gateRunning" INTEGER NOT NULL DEFAULT 0,
  "gate" JSONB,
  "lastProgressAt" TIMESTAMP(3),
  "hubUpdatedAt" TIMESTAMP(3),
  "changeSeq" BIGINT,
  "url" TEXT,
  "fetchedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("spaceId", "taskId")
);
CREATE INDEX "fork_hub_task_statuses_taskId_idx" ON "fork_hub_task_statuses"("taskId");

ALTER TABLE "fork_hub_task_statuses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY fork_hub_task_statuses_tenant ON "fork_hub_task_statuses"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY fork_hub_task_statuses_system ON "fork_hub_task_statuses"
  USING ((SELECT app_rls_bypass()));

-- Install-level, like other settings tables: no Space, so no row-level security.
CREATE TABLE "fork_hub_observer_state" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cursor" TEXT,
  "feedReadAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
