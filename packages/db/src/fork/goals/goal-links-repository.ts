import type { ForkGoalLinkExportRecord } from "@rakazo/contracts/fork";
import type { GoalLinks } from "@rakazo/core/fork";
import {
  forkFocusBoardEnabled,
  normalizeHubTaskIds,
  normalizeOfficeTaskId,
  normalizeOfficeTaskUrl,
} from "@rakazo/core/fork";
import type { PrismaClient } from "../../database/client.js";

const PAGE = 200;

export type StoredGoalLinks = GoalLinks & { nudgePaused: boolean; lastRunId: string | null };

const linkFields = {
  itemId: true,
  hubTaskIds: true,
  officeTaskId: true,
  officeTaskUrl: true,
  waitingOnNat: true,
  waitingOnNatSince: true,
  nudgePaused: true,
  lastRunId: true,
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

/** Idempotent: a retried tool call writes the same row. */
export async function saveGoalLinks(
  prisma: PrismaClient,
  input: { itemId: string; spaceId: string; botId: string; links: GoalLinks; lastRunId: string },
): Promise<StoredGoalLinks> {
  const { itemId, spaceId, botId, links, lastRunId } = input;
  const { itemId: _, ...saved } = await prisma.forkGoalLink.upsert({
    where: { itemId },
    create: { itemId, spaceId, botId, ...links, lastRunId },
    update: { ...links, lastRunId },
    select: linkFields,
  });
  return saved;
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
