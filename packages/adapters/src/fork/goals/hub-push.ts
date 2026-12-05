import type { HubTaskChangedEvent } from "@rakazo/contracts/fork";
import { HUB_OBSERVER_MAX_IDS } from "@rakazo/contracts/fork";
import { abortableDelay } from "@rakazo/core";
import { runAsSystem } from "@rakazo/db";
import { readCachedHubTaskKeys } from "@rakazo/db/fork";
import { bestEffort } from "@rakazo/logging";
import type { HubSyncDeps } from "./hub-status-sync.js";
import { applyHubTasks } from "./hub-status-sync.js";

/** Pushes that arrive this close together are read in one batch. */
const COALESCE_MS = 250;

/**
 * Handles accepted pushes: a push only says "read this task again". A task no goal's cache row
 * holds is left to the poll, which reads newly linked tasks itself, and a push whose `changeSeq`
 * is not newer than the cached one is ignored (pushes can repeat and arrive out of order).
 */
export function createHubPushReader(deps: HubSyncDeps) {
  const pending = new Set<string>();
  let waiting = false;
  const running = new Set<Promise<unknown>>();

  const flush = async () => {
    const ids = [...pending].slice(0, HUB_OBSERVER_MAX_IDS);
    for (const id of ids) pending.delete(id);
    if (ids.length === 0) return;
    await runAsSystem("fork hub status push", async () => {
      const cached = await readCachedHubTaskKeys(deps.prisma, ids);
      const spacesOf = new Map<string, Set<string>>();
      for (const row of cached)
        spacesOf.set(row.taskId, (spacesOf.get(row.taskId) ?? new Set()).add(row.spaceId));
      // Each accepted push earns a short credit at the hub, so this read takes no local token.
      const tasks = await deps.client.readTasks(ids, { credited: true });
      await applyHubTasks(deps, tasks, spacesOf);
    });
  };

  const schedule = () => {
    if (waiting) return;
    waiting = true;
    const pass = bestEffort(
      "fork.hub_push_read",
      (async () => {
        await abortableDelay(COALESCE_MS);
        waiting = false;
        await flush();
      })(),
    ).finally(() => {
      running.delete(pass);
      if (pending.size) schedule();
    });
    running.add(pass);
  };

  return {
    /** Decides at once whether the push needs a read; the read itself runs after the answer. */
    async accept(event: HubTaskChangedEvent): Promise<"queued" | "ignored"> {
      const cached = await runAsSystem("fork hub status push", () =>
        readCachedHubTaskKeys(deps.prisma, [event.id]),
      );
      const stale = cached.every(
        (row) => row.changeSeq !== null && row.changeSeq >= event.changeSeq,
      );
      if (cached.length === 0 || stale) return "ignored";
      pending.add(event.id);
      schedule();
      return "queued";
    },
    /** Resolves once queued reads have run; for tests and shutdown. */
    async settled(): Promise<void> {
      while (running.size) await Promise.allSettled([...running]);
    },
  };
}

export type HubPushReader = ReturnType<typeof createHubPushReader>;
