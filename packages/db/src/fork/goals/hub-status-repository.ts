import type { HubGateSummary, HubObserverTask } from "@rakazo/contracts/fork";
import type { HubTaskStatus } from "@rakazo/core/fork";
import { hubTaskIdsOf } from "@rakazo/core/fork";
import type { PrismaClient } from "../../database/client.js";
import { Prisma } from "../../database/client.js";
import { isUniqueViolation } from "../../database/prisma-errors.js";

/**
 * The cache of hub task statuses (docs/plans/focus-board.md, "3. Hub status ingest"): one row per
 * Space and linked task, holding ids, states and flags only. A write never replaces a row with an
 * older `changeSeq`, because pushes and feed pages can arrive out of order.
 */

type Db = Pick<PrismaClient, "forkHubTaskStatus">;
const OBSERVER_STATE_ID = "default";
/** The most items one pass reads to find linked task ids. */
const MAX_LINKED_ITEMS = 5_000;

/** The cached columns, with `changeSeq` as a number (the column is BIGINT; the hub's counter
 * stays within `Number.MAX_SAFE_INTEGER`, which the contract enforces). */
export type HubTaskStatusRow = Omit<
  Prisma.ForkHubTaskStatusUncheckedCreateInput,
  "spaceId" | "taskId" | "fetchedAt" | "changeSeq"
> & { changeSeq: number | null };

const seqOf = (value: bigint | number | null | undefined) =>
  value === null || value === undefined ? null : Number(value);

const date = (value: string | null | undefined) => (value ? new Date(value) : null);

/** Only a link on the configured hub origin reaches the board; a path is read against it. */
export function hubLink(url: string | null | undefined, origin: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, origin);
    return parsed.origin === new URL(origin).origin ? parsed.href : null;
  } catch {
    return null;
  }
}

/** The cached columns for a task the observer returned. */
export function hubTaskStatusRow(task: HubObserverTask, origin: string): HubTaskStatusRow {
  if (task.state === "unknown")
    return {
      state: "unknown",
      needsHuman: false,
      needsHumanReason: null,
      waitingOn: null,
      mergeDue: false,
      willStart: false,
      waitReason: null,
      waitUntil: null,
      runningSessions: 0,
      gateOk: null,
      gateRunning: 0,
      gate: Prisma.DbNull,
      lastProgressAt: null,
      hubUpdatedAt: null,
      changeSeq: task.changeSeq ?? null,
      url: null,
    };
  const gate: HubGateSummary | null = task.gate
    ? {
        ok: task.gate.ok ?? null,
        prs: task.gate.prs.map((pr) => ({
          repo: pr.repo,
          number: pr.number,
          ok: pr.ok ?? null,
          green: pr.green ?? null,
          reviews: pr.reviews ?? null,
          test: pr.test ?? null,
          waived: pr.waived ?? null,
          tier: pr.tier ?? null,
          why: pr.why,
        })),
        tasks: task.gate.tasks.map((gateTask) => ({
          id: gateTask.id,
          kind: gateTask.kind ?? null,
          state: gateTask.state,
        })),
      }
    : null;
  return {
    state: task.state,
    needsHuman: task.needsHuman,
    needsHumanReason: task.needsHumanReason ?? null,
    waitingOn: task.waitingOn ?? null,
    mergeDue: task.mergeDue,
    willStart: task.willStart,
    waitReason: task.waitReason ?? null,
    waitUntil: date(task.waitUntil),
    runningSessions: task.sessions.filter((session) => session.state === "running").length,
    gateOk: gate?.ok ?? null,
    gateRunning: gate?.tasks.filter((gateTask) => gateTask.state === "running").length ?? 0,
    gate: gate ?? Prisma.DbNull,
    lastProgressAt: date(task.lastProgressAt),
    hubUpdatedAt: date(task.updatedAt),
    changeSeq: task.changeSeq ?? null,
    url: hubLink(task.url, origin),
  };
}

const VISIBLE = [
  "state",
  "needsHuman",
  "needsHumanReason",
  "waitingOn",
  "mergeDue",
  "willStart",
  "waitUntil",
  "runningSessions",
  "gateOk",
  "gateRunning",
  "lastProgressAt",
  "url",
] as const;

const same = (a: unknown, b: unknown) =>
  a instanceof Date || b instanceof Date
    ? (a as Date | null)?.getTime() === (b as Date | null)?.getTime()
    : (a ?? null) === (b ?? null);

/**
 * Writes the statuses for these Spaces, skipping a row whose cached `changeSeq` is newer. Returns
 * the Spaces where something the board shows changed, so only those are signalled.
 */
export async function saveHubTaskStatuses(
  prisma: Db,
  writes: readonly { spaceId: string; taskId: string; row: HubTaskStatusRow }[],
  now: Date = new Date(),
): Promise<Set<string>> {
  const changed = new Set<string>();
  if (writes.length === 0) return changed;
  const existing = await prisma.forkHubTaskStatus.findMany({
    where: {
      OR: writes.map(({ spaceId, taskId }) => ({ spaceId, taskId })),
    },
  });
  const cached = new Map(existing.map((row) => [`${row.spaceId} ${row.taskId}`, row]));
  for (const { spaceId, taskId, row } of writes) {
    const before = cached.get(`${spaceId} ${taskId}`);
    const beforeSeq = seqOf(before?.changeSeq);
    const seq = row.changeSeq ?? beforeSeq;
    if (beforeSeq !== null && seq !== null && seq < beforeSeq) continue;
    const data = { ...row, changeSeq: seq === null ? null : BigInt(seq), fetchedAt: now };
    const guard =
      seq === null ? {} : { OR: [{ changeSeq: null }, { changeSeq: { lte: BigInt(seq) } }] };
    const updated = await prisma.forkHubTaskStatus.updateMany({
      where: { spaceId, taskId, ...guard },
      data,
    });
    if (updated.count === 0 && !before) {
      try {
        await prisma.forkHubTaskStatus.create({ data: { spaceId, taskId, ...data } });
      } catch (error) {
        // Another process cached it first; its row stands unless this one is newer.
        if (!isUniqueViolation(error)) throw error;
        await prisma.forkHubTaskStatus.updateMany({ where: { spaceId, taskId, ...guard }, data });
      }
    } else if (updated.count === 0) continue;
    if (!before || VISIBLE.some((key) => !same(before[key], data[key]))) changed.add(spaceId);
  }
  return changed;
}

/**
 * The cached status of these tasks in one Space. A task with no row is unknown. A row is
 * confirmed when it was last read, or when a complete feed read since then showed it unchanged;
 * the status rules treat a row confirmed too long ago as unknown.
 */
export async function readHubTaskStatuses(
  prisma: Db & Pick<PrismaClient, "forkHubObserverState">,
  spaceId: string,
  taskIds: readonly string[],
): Promise<Map<string, HubTaskStatus>> {
  if (taskIds.length === 0) return new Map();
  const [rows, feed] = await Promise.all([
    prisma.forkHubTaskStatus.findMany({ where: { spaceId, taskId: { in: [...taskIds] } } }),
    prisma.forkHubObserverState.findUnique({
      where: { id: OBSERVER_STATE_ID },
      select: { feedReadAt: true },
    }),
  ]);
  const feedReadAt = feed?.feedReadAt ?? null;
  return new Map(
    rows.map((row): [string, HubTaskStatus] => [
      row.taskId,
      {
        state: row.state as HubTaskStatus["state"],
        needsHuman: row.needsHuman,
        needsHumanReason: row.needsHumanReason as HubTaskStatus["needsHumanReason"],
        waitingOn: row.waitingOn as HubTaskStatus["waitingOn"],
        mergeDue: row.mergeDue,
        willStart: row.willStart,
        waitUntil: row.waitUntil,
        runningSessions: row.runningSessions,
        gateRunning: row.gateRunning,
        lastProgressAt: row.lastProgressAt,
        url: row.url,
        confirmedAt: feedReadAt && feedReadAt > row.fetchedAt ? feedReadAt : row.fetchedAt,
      },
    ]),
  );
}

/**
 * Which Spaces link each hub task: structured ids of open or parked items, and ids read from an
 * item's notes when it has none (the board reads both). One bounded pass over the install.
 */
export async function readLinkedHubTasks(
  prisma: Pick<PrismaClient, "scratchpadItem" | "forkGoalLink">,
): Promise<Map<string, Set<string>>> {
  const items = await prisma.scratchpadItem.findMany({
    where: { status: { in: ["open", "parked"] }, bot: { archivedAt: null } },
    select: { id: true, spaceId: true, title: true, notes: true },
    orderBy: { updatedAt: "desc" },
    take: MAX_LINKED_ITEMS,
  });
  const links = items.length
    ? await prisma.forkGoalLink.findMany({
        where: { itemId: { in: items.map((item) => item.id) } },
        select: { itemId: true, hubTaskIds: true },
      })
    : [];
  const linksOf = new Map(links.map((link) => [link.itemId, link]));
  const spacesOf = new Map<string, Set<string>>();
  for (const item of items)
    for (const id of hubTaskIdsOf(item, linksOf.get(item.id)).ids) {
      const spaces = spacesOf.get(id) ?? new Set<string>();
      spaces.add(item.spaceId);
      spacesOf.set(id, spaces);
    }
  return spacesOf;
}

export type CachedHubTaskKey = {
  spaceId: string;
  taskId: string;
  state: string;
  changeSeq: number | null;
  fetchedAt: Date;
};

/** The cached rows' keys, states and change counters, for these tasks or all. */
export async function readCachedHubTaskKeys(
  prisma: Db,
  taskIds?: readonly string[],
): Promise<CachedHubTaskKey[]> {
  const rows = await prisma.forkHubTaskStatus.findMany({
    where: taskIds ? { taskId: { in: [...taskIds] } } : {},
    select: { spaceId: true, taskId: true, state: true, changeSeq: true, fetchedAt: true },
  });
  return rows.map((row) => ({ ...row, changeSeq: seqOf(row.changeSeq) }));
}

/** Drops cached rows no open or parked goal links to any more. */
export async function pruneHubTaskStatuses(
  prisma: Db,
  linked: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<number> {
  const stale = (await readCachedHubTaskKeys(prisma)).filter(
    (row) => !linked.get(row.taskId)?.has(row.spaceId),
  );
  if (stale.length === 0) return 0;
  const { count } = await prisma.forkHubTaskStatus.deleteMany({
    where: { OR: stale.map(({ spaceId, taskId }) => ({ spaceId, taskId })) },
  });
  return count;
}

/** The stored change-feed cursor, verbatim, or null to start from the beginning. */
export async function readHubFeedCursor(
  prisma: Pick<PrismaClient, "forkHubObserverState">,
): Promise<string | null> {
  const row = await prisma.forkHubObserverState.findUnique({
    where: { id: OBSERVER_STATE_ID },
    select: { cursor: true },
  });
  return row?.cursor ?? null;
}

/**
 * Stores the cursor. `readAt` is given when the feed was read to its end, which confirms every
 * cached row that the feed did not change.
 */
export async function saveHubFeedCursor(
  prisma: Pick<PrismaClient, "forkHubObserverState">,
  cursor: string | null,
  readAt?: Date,
): Promise<void> {
  const data = readAt ? { cursor, feedReadAt: readAt } : { cursor };
  await prisma.forkHubObserverState.upsert({
    where: { id: OBSERVER_STATE_ID },
    create: { id: OBSERVER_STATE_ID, ...data },
    update: data,
  });
}
