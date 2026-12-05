import type { HubObserverTask } from "@rakazo/contracts/fork";
import { HUB_OBSERVER_MAX_IDS } from "@rakazo/contracts/fork";
import type { HubObserverConfig } from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import type { CachedHubTaskKey } from "@rakazo/db/fork";
import {
  hubTaskStatusRow,
  pruneHubTaskStatuses,
  readCachedHubTaskKeys,
  readHubFeedCursor,
  readLinkedHubTasks,
  saveHubFeedCursor,
  saveHubTaskStatuses,
} from "@rakazo/db/fork";
import { bestEffort, getLogger } from "@rakazo/logging";
import { goalsChanged } from "./goal-signals.js";
import type { HubObserverClient } from "./hub-observer-client.js";
import { HubObserverError } from "./hub-observer-client.js";

/**
 * Keeps the hub status cache current (docs/plans/focus-board.md, "3. Hub status ingest"). Pushes
 * only signal; every status comes from a read of the hub. Nothing here starts a run.
 */

/** Schedules the nudge checks of the bots with goals in these Spaces (part 4). */
export type NudgeCheckScheduler = (spaceIds: ReadonlySet<string>) => Promise<void>;

export type HubSyncDeps = {
  prisma: PrismaClient;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  /** Absent where nothing can schedule a job (the checks then wait for the safety sweep). */
  nudgeChecks?: NudgeCheckScheduler;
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
/**
 * A task the hub answered `unknown` for is read again after this long, doubling with each
 * unknown answer up to the cap, so a permanently unknown id does not drain the bucket.
 */
export const UNKNOWN_RETRY_BASE_MS = 2 * HUB_POLL_INTERVAL_MS;
export const UNKNOWN_RETRY_MAX_MS = 30 * 60_000;
/** A task in one of these states does not change by itself, so it alone keeps no feed read. */
const SETTLED_STATES = new Set(["done", "cancelled", "unknown"]);

/** How many unknown answers in a row each task got; the reconciler keeps it between passes. */
export type UnknownMisses = Map<string, number>;

/**
 * Part 4 hook: after hub status changed in these Spaces, the nudge checks of their bots are
 * rescheduled, so a goal whose hub task stopped running is checked at its new time and one the
 * hub now holds (waiting on Nat, or starting by itself) is not nudged.
 */
export async function afterHubStatusChanged(
  deps: Pick<HubSyncDeps, "nudgeChecks">,
  spaceIds: ReadonlySet<string>,
): Promise<void> {
  if (deps.nudgeChecks) await bestEffort("fork.goal_nudge_reschedule", deps.nudgeChecks(spaceIds));
}

/** Caches these tasks for the Spaces that link them, then signals the Spaces that changed. */
export async function applyHubTasks(
  deps: Pick<HubSyncDeps, "prisma" | "events" | "config" | "now" | "nudgeChecks">,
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
  if (changed.size) await afterHubStatusChanged(deps, changed);
  return changed;
}

const chunk = <T>(items: readonly T[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, index * size + size),
  );

function logHubError(step: string, error: unknown): void {
  if (error instanceof HubObserverError) {
    if (error.kind === "rate_limited") {
      // Expected now and then: what was not read stays pending for the next pass.
      getLogger().info("fork.hub_observer_deferred", { step, status: error.status });
      return;
    }
    getLogger().warn("fork.hub_observer_failed", { step, kind: error.kind, status: error.status });
    return;
  }
  getLogger().error(`fork.hub_observer ${step}`, error);
}

const unknownRetryMs = (misses: number) =>
  Math.min(UNKNOWN_RETRY_BASE_MS * 2 ** Math.max(misses - 1, 0), UNKNOWN_RETRY_MAX_MS);

/**
 * The ids to read by id this pass: linked tasks with no cache row for some Space that links them
 * first, then tasks cached as unknown whose retry is due.
 */
function idsToRead(
  linked: ReadonlyMap<string, ReadonlySet<string>>,
  cached: readonly CachedHubTaskKey[],
  misses: UnknownMisses,
  now: number,
): string[] {
  const rows = new Map(cached.map((row) => [`${row.spaceId} ${row.taskId}`, row]));
  const uncached: string[] = [];
  const unknown: string[] = [];
  for (const [taskId, spaces] of linked) {
    const own = [...spaces].map((space) => rows.get(`${space} ${taskId}`));
    if (own.some((row) => !row)) uncached.push(taskId);
    else if (own.some((row) => row!.state === "unknown")) {
      const readAt = Math.min(...own.map((row) => row!.fetchedAt.getTime()));
      if (now - readAt >= unknownRetryMs(misses.get(taskId) ?? 1)) unknown.push(taskId);
    }
  }
  return [...uncached, ...unknown];
}

/**
 * One poll pass, the fallback beside pushes. Tasks goals newly link, and unknown ones whose retry
 * is due, are read by id first, since nothing else will read them. Then, if the hub's call budget
 * still allows, the change feed is read from the stored cursor, but only while a linked task can
 * still change by itself. What the budget does not allow stays pending for the next pass.
 */
export async function reconcileHubTaskStatuses(
  deps: HubSyncDeps,
  misses: UnknownMisses = new Map(),
): Promise<void> {
  const now = deps.now?.() ?? new Date();
  const linked = await readLinkedHubTasks(deps.prisma);
  await pruneHubTaskStatuses(deps.prisma, linked);
  for (const taskId of misses.keys()) if (!linked.has(taskId)) misses.delete(taskId);
  const pending = idsToRead(
    linked,
    await readCachedHubTaskKeys(deps.prisma),
    misses,
    now.getTime(),
  );

  for (const ids of chunk(pending, HUB_OBSERVER_MAX_IDS).slice(0, MAX_ID_BATCHES_PER_PASS)) {
    if (deps.client.availableTokens() < 1) {
      getLogger().info("fork.hub_observer_deferred", { step: "batch read" });
      return;
    }
    let tasks: HubObserverTask[];
    try {
      tasks = await deps.client.readTasks(ids);
    } catch (error) {
      logHubError("batch read", error);
      return;
    }
    for (const task of tasks)
      if (task.state === "unknown") misses.set(task.id, (misses.get(task.id) ?? 0) + 1);
      else misses.delete(task.id);
    await applyHubTasks(deps, tasks, linked);
  }

  const changing = (await readCachedHubTaskKeys(deps.prisma)).some(
    (row) => !SETTLED_STATES.has(row.state) && linked.get(row.taskId)?.has(row.spaceId),
  );
  if (changing && deps.client.availableTokens() >= 1) await readFeed(deps, linked);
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
    // Read to its end, the feed confirms every cached row it did not change.
    const readAt = result.more ? undefined : (deps.now?.() ?? new Date());
    await saveHubFeedCursor(deps.prisma, cursor, readAt);
    if (!result.more) return;
  }
}

/** The pass, gated to once per 45 s and skipped while the hub asked to wait. */
export function createHubStatusReconciler(deps: HubSyncDeps): () => Promise<void> {
  let lastRun: number | undefined;
  const misses: UnknownMisses = new Map();
  return async () => {
    const now = (deps.now?.() ?? new Date()).getTime();
    if (lastRun !== undefined && now - lastRun < HUB_POLL_INTERVAL_MS) return;
    const blocked = deps.client.blockedUntil();
    if (blocked && blocked.getTime() > now) return;
    lastRun = now;
    await reconcileHubTaskStatuses(deps, misses);
  };
}
