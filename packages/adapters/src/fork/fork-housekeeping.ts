import type { HubObserverConfig } from "@rakazo/core/fork";
import { readHubObserverConfig } from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { HubObserverClient } from "./goals/hub-observer-client.js";
import { createHubObserverClient } from "./goals/hub-observer-client.js";
import type { HubPushReader } from "./goals/hub-push.js";
import { createHubPushReader } from "./goals/hub-push.js";
import { createHubStatusReconciler } from "./goals/hub-status-sync.js";

type Env = Readonly<Record<string, string | undefined>>;
type Deps = { prisma: PrismaClient; events?: Pick<ThreadEvents, "publishSpaceChange"> };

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
 * The fork's housekeeping entry for the job reconciler: the hub status poll. Undefined (nothing
 * added) unless the Focus board is on and the hub observer is configured.
 */
export function createForkHousekeeping(
  deps: Deps,
  env: Env = process.env,
): (() => Promise<void>) | undefined {
  const config = hubObserverConfigFrom(env);
  if (!config) return undefined;
  const reconcile = createHubStatusReconciler({
    ...deps,
    config,
    client: hubObserverClientFor(config),
  });
  return () => runAsSystem("fork hub status poll", reconcile);
}

/** The push reader for the hub events route, or null when push is off (no webhook secret). */
export function createForkHubPushReader(
  deps: Deps,
  env: Env = process.env,
): { reader: HubPushReader; secret: string } | null {
  const config = hubObserverConfigFrom(env);
  if (!config?.webhookSecret) return null;
  return {
    reader: createHubPushReader({ ...deps, config, client: hubObserverClientFor(config) }),
    secret: config.webhookSecret,
  };
}
