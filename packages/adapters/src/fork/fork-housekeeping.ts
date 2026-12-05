import type { JobPublisher } from "@rakazo/adapter-kit";
import type { HubObserverConfig } from "@rakazo/core/fork";
import { forkFocusBoardEnabled, readHubObserverConfig } from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { createRetentionPruner, runAsSystem } from "@rakazo/db";
import { pruneGoalNudges } from "@rakazo/db/fork";
import { bestEffort, getLogger } from "@rakazo/logging";
import { createGoalNudgeReconciler, rescheduleGoalNudgesInSpaces } from "./goals/goal-nudge.js";
import type { HubObserverClient } from "./goals/hub-observer-client.js";
import { createHubObserverClient } from "./goals/hub-observer-client.js";
import type { HubPushReader } from "./goals/hub-push.js";
import { createHubPushReader } from "./goals/hub-push.js";
import type { NudgeCheckScheduler } from "./goals/hub-status-sync.js";
import { createHubStatusReconciler } from "./goals/hub-status-sync.js";

type Env = Readonly<Record<string, string | undefined>>;
type Deps = {
  prisma: PrismaClient;
  events?: Partial<Pick<ThreadEvents, "publishSpaceChange" | "notify">>;
  /** Without jobs (a test, a tool), nudges are neither swept nor rescheduled. */
  jobs?: Pick<JobPublisher, "enqueue">;
  billingEnabled?: boolean;
};

/** Hub status moved in these Spaces: their bots' nudge checks are scheduled again (part 4). */
function nudgeChecksFor(deps: Deps, env: Env): NudgeCheckScheduler | undefined {
  const { jobs } = deps;
  if (!jobs) return undefined;
  return (spaceIds) => rescheduleGoalNudgesInSpaces({ prisma: deps.prisma, jobs, env }, spaceIds);
}

// One client per process and configuration, so the push reader and the poll spend one budget.
const clients = new Map<string, HubObserverClient>();
const reported = new Set<string>();

/** The hub observer configuration, or null when part 3 is off. A misconfiguration is logged once,
 * by variable name only. */
export function hubObserverConfigFrom(env: Env): HubObserverConfig | null {
  const result = readHubObserverConfig(env);
  if (result.enabled) return result.config;
  if (result.problem && !reported.has(result.problem)) {
    reported.add(result.problem);
    getLogger().warn("fork.hub_observer_config", { problem: result.problem });
  }
  return null;
}

export function hubObserverClientFor(config: HubObserverConfig): HubObserverClient {
  const key = `${config.origin} ${config.token}`;
  let client = clients.get(key);
  if (!client) {
    client = createHubObserverClient(config);
    clients.set(key, client);
  }
  return client;
}

/**
 * The fork's housekeeping entry for the job reconciler: the hub status poll (part 3), and the
 * nudge safety sweep and nudge history retention (part 4). Undefined (nothing added) while the
 * Focus board is off. Each step gates its own interval, so a slow one never holds back another.
 */
export function createForkHousekeeping(
  deps: Deps,
  env: Env = process.env,
): (() => Promise<void>) | undefined {
  if (!forkFocusBoardEnabled(env)) return undefined;
  const steps: [string, () => Promise<void>][] = [];
  const config = hubObserverConfigFrom(env);
  if (config) {
    const reconcile = createHubStatusReconciler({
      ...deps,
      config,
      client: hubObserverClientFor(config),
      nudgeChecks: nudgeChecksFor(deps, env),
    });
    steps.push(["fork hub status poll", reconcile]);
  }
  if (deps.jobs) {
    steps.push([
      "fork goal nudge sweep",
      createGoalNudgeReconciler({ ...deps, jobs: deps.jobs, env }),
    ]);
    steps.push([
      "fork goal nudge retention",
      createRetentionPruner("fork_goal_nudges", (at) => pruneGoalNudges(deps.prisma, at)),
    ]);
  }
  if (!steps.length) return undefined;
  return () =>
    runAsSystem("fork housekeeping", async () => {
      await Promise.all(steps.map(([label, step]) => bestEffort(label, step())));
    });
}

/** The push reader for the hub events route, or null when push is off (no webhook secret). */
export function createForkHubPushReader(
  deps: Deps,
  env: Env = process.env,
): { reader: HubPushReader; secret: string } | null {
  const config = hubObserverConfigFrom(env);
  if (!config?.webhookSecret) return null;
  return {
    reader: createHubPushReader({
      ...deps,
      config,
      client: hubObserverClientFor(config),
      nudgeChecks: nudgeChecksFor(deps, env),
    }),
    secret: config.webhookSecret,
  };
}
