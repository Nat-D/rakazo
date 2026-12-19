import type { ForkGoalLinkExportRecord } from "@rakazo/contracts/fork";
import type { GoalLinkChange, GoalLinks } from "@rakazo/core/fork";
import {
  applyGoalLinkChange,
  forkFocusBoardEnabled,
  normalizeHubTaskIds,
  normalizeOfficeTaskId,
  normalizeOfficeTaskUrl,
} from "@rakazo/core/fork";
import type { Prisma, PrismaClient } from "../../database/client.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../../database/transaction-retry.js";

const PAGE = 200;

export type StoredGoalLinks = GoalLinks & {
  nudgePaused: boolean;
  lastRunId: string | null;
  /** Bumped by every link save and every clear. */
  version: number;
  /** The reason the last clear removed, and when; null before any clear. */
  lastClearedReason: string | null;
  lastClearedAt: Date | null;
};

const linkFields = {
  itemId: true,
  hubTaskIds: true,
  officeTaskId: true,
  officeTaskUrl: true,
  waitingOnNat: true,
  waitingOnNatSince: true,
  nudgePaused: true,
  lastRunId: true,
  version: true,
  lastClearedReason: true,
  lastClearedAt: true,
} as const;

/** The links of one bot's items. */
export async function readGoalLinks(
  prisma: PrismaClient,
  bot: { spaceId: string; botId: string },
  itemIds: readonly string[],
): Promise<Map<string, StoredGoalLinks>> {
  if (itemIds.length === 0) return new Map();
  const rows = await prisma.forkGoalLink.findMany({
    where: { spaceId: bot.spaceId, botId: bot.botId, itemId: { in: [...itemIds] } },
    select: linkFields,
  });
  return new Map(rows.map(({ itemId, ...links }) => [itemId, links]));
}

type LinkFieldWrite = Partial<
  Pick<
    StoredGoalLinks,
    | "hubTaskIds"
    | "officeTaskId"
    | "officeTaskUrl"
    | "waitingOnNat"
    | "waitingOnNatSince"
    | "lastClearedReason"
    | "lastClearedAt"
  >
>;

/**
 * The fields a link save writes: only those its call set, applied to the row as it is now. A call
 * that did not pass `waitingOnNat` never writes the mark or `lastCleared*`, whatever it read
 * earlier. Clearing a mark records the cleared reason and time. Re-setting the reason the last
 * clear removed, from a run that started before that clear, is stale: the mark is left alone.
 */
export function goalLinkFieldWrite(
  current: StoredGoalLinks | null,
  change: GoalLinkChange,
  at: { now: Date; runStartedAt: Date },
): { write: LinkFieldWrite; staleWaitingOnNat: boolean } | { error: string } {
  const merged = applyGoalLinkChange(current, change, at.now);
  if ("error" in merged) return merged;
  const write: LinkFieldWrite = {};
  if (change.hubTaskIds !== undefined || change.removeHubTaskIds !== undefined)
    write.hubTaskIds = merged.value.hubTaskIds;
  if (change.officeTaskId !== undefined) write.officeTaskId = merged.value.officeTaskId;
  if (change.officeTaskUrl !== undefined) write.officeTaskUrl = merged.value.officeTaskUrl;
  const reason = change.waitingOnNat;
  const mark = current?.waitingOnNat ?? null;
  if (reason === undefined || reason === mark) return { write, staleWaitingOnNat: false };
  if (reason === null)
    return {
      write: {
        ...write,
        waitingOnNat: null,
        waitingOnNatSince: null,
        lastClearedReason: mark,
        lastClearedAt: at.now,
      },
      staleWaitingOnNat: false,
    };
  const clearedAt = current?.lastClearedAt;
  if (clearedAt && at.runStartedAt < clearedAt && reason === current?.lastClearedReason)
    return { write, staleWaitingOnNat: true };
  return {
    write: { ...write, waitingOnNat: reason, waitingOnNatSince: at.now },
    staleWaitingOnNat: false,
  };
}

/** Takes the bot thread's row lock, the same one `clearGoalWaitingOnNat` takes. */
async function lockBotThread(tx: Prisma.TransactionClient, botId: string): Promise<void> {
  const bot = await tx.bot.findUnique({
    where: { id: botId },
    select: { thread: { select: { id: true } } },
  });
  const threadId = bot?.thread?.id;
  if (threadId) await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
}

export type SavedGoalLinks = {
  links: StoredGoalLinks;
  /** True when the call re-set a reason that was cleared after its run started; not restored. */
  staleWaitingOnNat: boolean;
};

/**
 * Saves one tool call's link change after its item write. Field-wise and compare-and-set under the
 * bot thread's lock: the row is read inside the lock, only the call's own fields are applied to
 * it, and the update is conditioned on the version just read and bumps it. Whatever the call read
 * before its item write is never written back, so a concurrent clear is never undone. A retried
 * call applies the same change again, which leaves the same links.
 */
export async function saveGoalLinkChange(
  prisma: PrismaClient,
  input: {
    itemId: string;
    spaceId: string;
    botId: string;
    change: GoalLinkChange;
    lastRunId: string;
    /** When the calling run started, for the stale re-set rule. */
    runStartedAt: Date;
    now?: Date;
  },
): Promise<{ value: SavedGoalLinks } | { error: string }> {
  const { itemId, spaceId, botId, change, lastRunId, runStartedAt } = input;
  return prisma.$transaction(async (tx) => {
    await lockBotThread(tx, botId);
    const found = await tx.forkGoalLink.findUnique({ where: { itemId }, select: linkFields });
    const current = found ? storedLinks(found) : null;
    const now = input.now ?? new Date();
    const planned = goalLinkFieldWrite(current, change, { now, runStartedAt });
    if ("error" in planned) return planned;
    const data = { ...planned.write, lastRunId };
    if (!current) {
      const created = await tx.forkGoalLink.create({
        data: { itemId, spaceId, botId, ...data, version: 1 },
        select: linkFields,
      });
      return {
        value: { links: storedLinks(created), staleWaitingOnNat: planned.staleWaitingOnNat },
      };
    }
    const updated = await tx.forkGoalLink.updateMany({
      where: { itemId, version: current.version },
      data: { ...data, version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new Error("The goal link changed while it was being saved.");
    const saved = await tx.forkGoalLink.findUniqueOrThrow({
      where: { itemId },
      select: linkFields,
    });
    return { value: { links: storedLinks(saved), staleWaitingOnNat: planned.staleWaitingOnNat } };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}

function storedLinks({
  itemId: _,
  ...links
}: StoredGoalLinks & { itemId: string }): StoredGoalLinks {
  return links;
}

/** Export records for these items' links; nothing while the fork switch is off. */
export async function* exportForkGoalLinks(
  prisma: PrismaClient,
  spaceId: string,
  itemIds: readonly string[],
): AsyncGenerator<ForkGoalLinkExportRecord> {
  if (!forkFocusBoardEnabled(process.env)) return;
  for (let start = 0; start < itemIds.length; start += PAGE) {
    const rows = await prisma.forkGoalLink.findMany({
      where: { spaceId, itemId: { in: itemIds.slice(start, start + PAGE) } },
      orderBy: { itemId: "asc" },
      select: linkFields,
    });
    for (const row of rows)
      yield {
        type: "fork_goal_link",
        itemId: row.itemId,
        hubTaskIds: row.hubTaskIds,
        officeTaskId: row.officeTaskId,
        officeTaskUrl: row.officeTaskUrl,
        nudgePaused: row.nudgePaused,
      };
  }
}

/**
 * Writes an imported item's links. `itemId` is the new item's id. The record comes from a file,
 * so each field is checked again; a record with an invalid value, or whose item is not in this
 * Space, is skipped. The last run is never carried over.
 */
export async function importForkGoalLink(
  prisma: PrismaClient,
  spaceId: string,
  itemId: string,
  record: ForkGoalLinkExportRecord,
): Promise<void> {
  const hubTaskIds = normalizeHubTaskIds(record.hubTaskIds);
  const officeTaskId = normalizeOfficeTaskId(record.officeTaskId ?? "");
  const officeTaskUrl = normalizeOfficeTaskUrl(record.officeTaskUrl ?? "");
  if ("error" in hubTaskIds || "error" in officeTaskId || "error" in officeTaskUrl) return;
  const item = await prisma.scratchpadItem.findFirst({
    where: { id: itemId, spaceId },
    select: { botId: true },
  });
  if (!item) return;
  await prisma.forkGoalLink.create({
    data: {
      itemId,
      spaceId,
      botId: item.botId,
      hubTaskIds: hubTaskIds.value,
      officeTaskId: officeTaskId.value,
      officeTaskUrl: officeTaskUrl.value,
      nudgePaused: record.nudgePaused,
    },
  });
}
