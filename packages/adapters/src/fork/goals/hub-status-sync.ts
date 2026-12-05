import type { HubObserverTask } from "@rakazo/contracts/fork";
import type { HubObserverConfig } from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  hubTaskStatusRow,
  pruneHubTaskStatuses,
  readCachedHubTaskKeys,
  readHubFeedCursor,
  readLinkedHubTasks,
  saveHubFeedCursor,
  saveHubTaskStatuses,
} from "@rakazo/db/fork";
import { getLogger } from "@rakazo/logging";
import { goalsChanged } from "./goal-signals.js";
import type { HubObserverClient } from "./hub-observer-client.js";
import { HubObserverError } from "./hub-observer-client.js";

/**
 * Keeps the hub status cache current (docs/plans/focus-board.md, "3. Hub status ingest"). Pushes
 * only signal; every status comes from a read of the hub. Nothing here starts a run.
 */

export type HubSyncDeps = {
  prisma: PrismaClient;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  client: HubObserverClient;
  config: HubObserverConfig;
  now?: () => Date;
};

/** At most this many batch reads of newly linked tasks per pass. */
export const MAX_ID_BATCHES_PER_PASS = 10;
/** At most this many feed pages per pass; the rest wait for the next pass. */
export const MAX_FEED_PAGES_PER_PASS = 10;
/** The poll runs every 45 s at most (H5). */
export const HUB_POLL_INTERVAL_MS = 45_000;
/** A task in one of these states does not change by itself, so it alone keeps no poll going. */
const FINAL_STATES = new Set(["done", "cancelled"]);

/**
 * Part 4 hook: after hub status changed in these Spaces, the nudge checks of their bots are
 * rescheduled. Nothing to do until nudges exist.
 */
export async function afterHubStatusChanged(_spaceIds: ReadonlySet<string>): Promise<void> {
  // fork: focus board part 4 reschedules nudge checks here.
}

/** Caches these tasks for the Spaces that link them, then signals the Spaces that changed. */
export async function applyHubTasks(
  deps: Pick<HubSyncDeps, "prisma" | "events" | "config" | "now">,
  tasks: readonly HubObserverTask[],
  spacesOf: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Set<string>> {
  const writes = tasks.flatMap((task) =>
    [...(spacesOf.get(task.id) ?? [])].map((spaceId) => ({
      spaceId,
      taskId: task.id,
      row: hubTaskStatusRow(task, deps.config.origin),
    })),
  );
  const changed = await saveHubTaskStatuses(deps.prisma, writes, deps.now?.() ?? new Date());
  for (const spaceId of changed) goalsChanged(deps.events, spaceId);
  if (changed.size) await afterHubStatusChanged(changed);
  return changed;
}

const chunk = <T>(items: readonly T[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, index * size + size),
  );

function logHubError(step: string, error: unknown): void {
  if (error instanceof HubObserverError) {
    // A 429 is expected now and then; the next pass waits for it.
    if (error.kind === "rate_limited") return;
    getLogger().warn("fork.hub_observer_failed", { step, kind: error.kind, status: error.status });
    return;
  }
  getLogger().error(`fork.hub_observer ${step}`, error);
}

/**
 * One poll pass, the fallback beside pushes. Reads the change feed from the stored cursor, then
 * reads tasks that goals newly link to in batches, within the hub's call budget. It does nothing
 * while no open or parked goal links a task that can still change.
 */
export async function reconcileHubTaskStatuses(deps: HubSyncDeps): Promise<void> {
  const linked = await readLinkedHubTasks(deps.prisma);
  await pruneHubTaskStatuses(deps.prisma, linked);
  const cached = await readCachedHubTaskKeys(deps.prisma);
  const cachedPairs = new Set(cached.map((row) => `${row.spaceId} ${row.taskId}`));
  const newIds = [...linked]
    .filter(([taskId, spaces]) =>
      [...spaces].some((space) => !cachedPairs.has(`${space} ${taskId}`)),
    )
    .map(([taskId]) => taskId);
  const states = await deps.prisma.forkHubTaskStatus.findMany({
    where: { state: { notIn: [...FINAL_STATES] } },
    select: { taskId: true },
    distinct: ["taskId"],
  });
  const changing = states.some((row) => linked.has(row.taskId));
  if (!changing && newIds.length === 0) return;

  if (changing) await readFeed(deps, linked);
  for (const ids of chunk(newIds, 100).slice(0, MAX_ID_BATCHES_PER_PASS)) {
    try {
      await applyHubTasks(deps, await deps.client.readTasks(ids), linked);
    } catch (error) {
      logHubError("batch read", error);
      return;
    }
  }
}

async function readFeed(
  deps: HubSyncDeps,
  linked: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  let cursor = await readHubFeedCursor(deps.prisma);
  for (let page = 0; page < MAX_FEED_PAGES_PER_PASS; page += 1) {
    let result: Awaited<ReturnType<HubObserverClient["readFeed"]>>;
    try {
      result = await deps.client.readFeed(cursor, { followUp: page > 0 });
    } catch (error) {
      if (error instanceof HubObserverError && error.kind === "cursor_reset") {
        // The hub forgot the cursor: start again from the beginning on the next pass.
        await saveHubFeedCursor(deps.prisma, null);
        getLogger().info("fork.hub_observer_cursor_reset");
        return;
      }
      logHubError("feed", error);
      return;
    }
    await applyHubTasks(deps, result.tasks, linked);
    cursor = result.cursor;
    await saveHubFeedCursor(deps.prisma, cursor);
    if (!result.more) return;
  }
}

/** The pass, gated to once per 45 s and skipped while the hub asked to wait. */
export function createHubStatusReconciler(deps: HubSyncDeps): () => Promise<void> {
  let lastRun: number | undefined;
  return async () => {
    const now = (deps.now?.() ?? new Date()).getTime();
    if (lastRun !== undefined && now - lastRun < HUB_POLL_INTERVAL_MS) return;
    const blocked = deps.client.blockedUntil();
    if (blocked && blocked.getTime() > now) return;
    lastRun = now;
    await reconcileHubTaskStatuses(deps);
  };
}
