import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Fork hooks in upstream files (docs/plans/focus-board.md, "Upstream files touched, per PR").
 * A rebase onto upstream that resolves a conflict by dropping one would switch the fork feature
 * off without an error, so each hook is checked here.
 */
const HOOKS = [
  ["packages/db/prisma/schema.prisma", /^\/\/ ---- fork: focus board ----$/m],
  ["packages/db/prisma/schema.prisma", /^model ForkGoalLink \{$/m],
  ["packages/db/src/database/row-security.ts", /^\s*\.\.\.FORK_ROW_SECURITY_MODELS,$/m],
  [
    "packages/adapters/src/tools/builtin.tool-definition.ts",
    /builtinAgentTools: ConnectorTool\[\] = forkExtendToolDefinitions\(\[/,
  ],
  ["packages/adapters/src/runs/tools/run-tools.ts", /^forkWrapToolHandlers\(TOOL_HANDLERS\);$/m],
  ["apps/api/src/router.ts", /\.\.\.forkWrapMemoryRoutes\(memoryRoutes\(ctx\), ctx\)/],
  ["packages/contracts/src/account/account-export.ts", /\.\.\.FORK_ACCOUNT_EXPORT_RECORDS,/],
  ["packages/db/src/account/account-export.ts", /yield\* exportForkGoalLinks\(/],
  ["apps/api/src/account/account-import.ts", /if \(isForkAccountRecord\(record\)\)/],
  ["apps/api/src/cli/space-transfer/transfer-tables.ts", /\.\.\.FORK_TRANSFER_TABLE_PLANS,/],
  ["packages/testkit/src/evals/suites/tool-choice-cases.ts", /\.\.\.FORK_GOAL_LINK_CASES,/],
  // PR 2: goal status, board and badge.
  ["packages/contracts/src/rpc/app-contract.ts", /^\s*\.\.\.forkRpc,$/m],
  ["packages/contracts/src/spaces/space.ts", /^\s*"goals",\n\]\);/m],
  ["apps/api/src/router.ts", /^\s*\.\.\.forkRoutes\(ctx\),$/m],
  [
    "apps/web/src/lib/query/space-changes.ts",
    /\["usage", "breakdown"\],[^\]]*\.\.\.FORK_GOAL_READS,/,
  ],
  [
    "apps/web/src/lib/query/space-changes.ts",
    /routines: \[\["routines", "list"\], \.\.\.FORK_GOAL_READS\]/,
  ],
  ["apps/web/src/lib/query/space-changes.ts", /^\s*goals: FORK_GOAL_READS,$/m],
  ["apps/web/src/App.tsx", /const forkRailRoutes = useForkAppRailRoutes\(\);/],
  ["apps/web/src/App.tsx", /^\s*\{forkRailRoutes\}$/m],
  [
    "apps/web/src/pages/shell/sidebar/sidebar-header.tsx",
    /<ForkSidebarHeaderSlot mini=\{mini\} \/>/,
  ],
  ["apps/web/src/pages/shell/sidebar/sidebar-footer.tsx", /<ForkPhoneMenuSlot onOpen=/],
  // The badge is a sibling of the tile's button, right after its ChatMenu, never inside it.
  [
    "apps/web/src/pages/shell/sidebar/sidebar-roster.tsx",
    /<\/ChatMenu>\s*\{\/\* fork: focus board \*\/\}\s*<ForkRosterTileBadge/,
  ],
  // PR 3: hub status ingest.
  ["packages/db/prisma/schema.prisma", /^model ForkHubTaskStatus \{$/m],
  ["packages/db/prisma/schema.prisma", /^model ForkHubObserverState \{$/m],
  [
    "packages/adapters/src/runs/wakeups/job-reconciler.ts",
    /^\s*deps\.forkHousekeeping, \/\/ fork: focus board$/m,
  ],
  // PR 4 passes the composition deps whole, so the housekeeping can also schedule nudge checks.
  [
    "packages/adapters/src/runs/assembly/run-runtime.ts",
    /forkHousekeeping: createForkHousekeeping\(deps\), \/\/ fork: focus board/,
  ],
  [
    "apps/api/src/webhooks/webhook.ts",
    /^\s*forkMountHubEvents\(app, deps\); \/\/ fork: focus board/m,
  ],
  [
    "apps/api/src/http/sessionless-routes.ts",
    /^\s*\.\.\.FORK_SESSIONLESS_ROUTES, \/\/ fork: focus board$/m,
  ],
  [
    "apps/api/src/http/inbound-ingress.test.ts",
    /&&\s*!\(key in FORK_SESSIONLESS_ROUTES\), \/\/ fork: focus board/,
  ],
  [
    "apps/api/src/http/raw-routes.postgres.test.ts",
    /^\s*stubForkRawRouteEnv\(\); \/\/ fork: focus board$/m,
  ],
  // PR 4: nudges.
  ["packages/db/prisma/schema.prisma", /^model ForkGoalNudge \{$/m],
  ["packages/db/prisma/schema.prisma", /^model ForkGoalBotSettings \{$/m],
  ["packages/db/prisma/schema.prisma", /^model ForkGoalUserSettings \{$/m],
  ["packages/contracts/src/runs/runs.ts", /^\s*\.\.\.FORK_RUN_TRIGGERS, \/\/ fork: focus board$/m],
  [
    "packages/adapter-kit/src/background-jobs.ts",
    /^\s*\.\.\.FORK_JOB_PAYLOAD_SCHEMAS, \/\/ fork: focus board$/m,
  ],
  [
    "packages/adapter-kit/src/types.ts",
    /export interface BackgroundJobPayloads extends ForkBackgroundJobPayloads \{/,
  ],
  [
    "packages/adapters/src/runs/wakeups/background-job-handlers.ts",
    /"fork\.goal-nudge-check": \(\{ botId, retry \}\) => checkGoalNudges\(deps, botId, retry\), \/\/ fork: focus board/,
  ],
  [
    "packages/adapters/src/runs/lifecycle/run-complete.ts",
    /await bestEffort\("fork\.goal-run-ended", forkAfterRunComplete\(ctx\)\); \/\/ fork: focus board/,
  ],
  [
    "packages/adapters/src/runs/turn/tool-step-outcomes.test.ts",
    /^\s*goal_nudge: false, \/\/ fork: focus board$/m,
  ],
  // MCP client ID setup.
  ["packages/adapters/src/mcp/mcp-server-tool.ts", /oauthClient: forkMcpToolOAuthClient\(args\),/],
  ["apps/web/src/pages/shell/chat/message-cards.tsx", /clientSetup\.offer\(err\);/],
  [
    "apps/web/src/pages/shell/chat/message-cards.tsx",
    /\{clientSetup\.form\(\(\) => void authorize\(\)\)/,
  ],
  ["apps/web/src/pages/shell/chat/message-cards.tsx", /hidden=\{clientSetup\.open\}/],
];

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("every fork hook in an upstream file is still in place", () => {
  for (const [path, hook] of HOOKS)
    assert.match(read(path), hook, `${path} lost its fork hook ${hook}`);
});

// ESM evaluates every import before the entry's own `loadRootEnv()` call, so the loader has to
// be the first import or a switch set only in `.env` reads as unset where modules read it on load.
test("the API and worker entries load .env before any other import", () => {
  for (const path of ["apps/api/src/index.ts", "apps/worker/src/index.ts"]) {
    const firstImport = read(path).match(/^import .*$/m)?.[0];
    assert.equal(firstImport, 'import "./fork/fork-load-env-first.js";', path);
  }
});

test("each fork package still exports its ./fork entry", () => {
  for (const name of ["core", "contracts", "db", "adapters"]) {
    const { exports } = JSON.parse(read(`packages/${name}/package.json`));
    assert.ok(exports["./fork"], `packages/${name}/package.json lost its ./fork export`);
  }
});

test("the fork migrations keep their fork_ names", () => {
  const sql = read(
    "packages/db/prisma/migrations/20270112000000_fork_focus_board_goal_links/migration.sql",
  );
  assert.match(sql, /CREATE TABLE "fork_goal_links"/);
  const hub = read(
    "packages/db/prisma/migrations/20270113000000_fork_focus_board_hub_statuses/migration.sql",
  );
  assert.match(hub, /CREATE TABLE "fork_hub_task_statuses"/);
  const nudges = read(
    "packages/db/prisma/migrations/20270114000000_fork_focus_board_nudges/migration.sql",
  );
  assert.match(nudges, /CREATE TABLE "fork_goal_nudges"/);
  const waiting = read(
    "packages/db/prisma/migrations/20270117000000_fork_focus_board_waiting_on_nat/migration.sql",
  );
  assert.match(waiting, /ALTER TABLE "fork_goal_links" ADD COLUMN "waitingOnNat" TEXT;/);
  const version = read(
    "packages/db/prisma/migrations/20270118000000_fork_focus_board_link_version/migration.sql",
  );
  assert.match(
    version,
    /ALTER TABLE "fork_goal_links" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;/,
  );
});

test("the hub events route is never an inbound delivery route", () => {
  // The public inbound-only listener serves only these; the hub push stays on the app's own port.
  assert.doesNotMatch(read("apps/api/src/http/sessionless-routes.ts"), /integrations\/hub/);
});
