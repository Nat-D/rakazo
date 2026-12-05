import { ACTIVE_RUN_STATUSES, computerUsingRuns } from "@rakazo/core";
import type { AutoNudgeInput, NudgeAccountSettings, NudgeGoalInput } from "@rakazo/core/fork";
import type { PrismaClient } from "../../database/client.js";
import { storedMessageBlocks } from "../../threads/message-blocks.js";
import type { NudgeDb } from "./goal-nudge-repository.js";
import {
  lastOwnerMessageAt,
  NUDGE_RECORDS_LOOKBACK_MS,
  nudgeGoalInput,
  readAccountNudgeRecords,
  readNudgeAccountSettings,
  readNudgeRecords,
} from "./goal-nudge-repository.js";
import type { GoalDb, ReadHubStatuses } from "./goal-read-model.js";
import { readGoalStatuses } from "./goal-read-model.js";

/** The latest bot messages searched for a question card still waiting on an answer. */
const PENDING_ASK_SCAN = 20;

export type BotNudgeState = {
  bot: { id: string; spaceId: string; userId: string; threadId: string };
  settings: NudgeAccountSettings;
  input: AutoNudgeInput;
  goals: ReadonlyMap<string, NudgeGoalInput>;
};

export type BotNudgeQuery = {
  botId: string;
  now: Date;
  /** The server's Focus board switch. */
  enabled: boolean;
  readHubStatuses?: ReadHubStatuses;
  /** Whether the owner may run models now (billing); absent means yes. */
  modelAccess?: (scope: { spaceId: string; userId: string }) => Promise<boolean>;
};

type Db = GoalDb & NudgeDb & Pick<PrismaClient, "spaceMember">;

/**
 * Everything the nudge policy decides one bot's nudges from, read fresh. Null for a bot without
 * its own chat, which can never be nudged.
 */
export async function readBotNudgeState(
  db: Db,
  query: BotNudgeQuery,
): Promise<BotNudgeState | null> {
  const { now } = query;
  const bot = await db.bot.findUnique({
    where: { id: query.botId },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      archivedAt: true,
      thread: { select: { id: true } },
      space: { select: { pausedAt: true, deletingAt: true } },
    },
  });
  if (!bot?.thread) return null;
  const scope = { spaceId: bot.spaceId, userId: bot.userId };
  const [settings, botSettings, member, busyRun, recentBotMessages, ownerMessageAt] =
    await Promise.all([
      readNudgeAccountSettings(db, bot.userId),
      db.forkGoalBotSettings.findUnique({ where: { botId: bot.id }, select: { autoNudge: true } }),
      db.spaceMember.findUnique({
        where: { spaceId_userId: scope },
        select: { id: true },
      }),
      db.run.findFirst({
        where: {
          botId: bot.id,
          status: { in: [...ACTIVE_RUN_STATUSES] },
          ...computerUsingRuns(now),
        },
        select: { id: true },
      }),
      db.message.findMany({
        where: { threadId: bot.thread.id, role: "bot" },
        orderBy: { seq: "desc" },
        take: PENDING_ASK_SCAN,
        select: { id: true, blocks: true },
      }),
      lastOwnerMessageAt(db, bot.id),
    ]);
  const unavailable =
    !!bot.archivedAt ||
    !!bot.space.pausedAt ||
    !!bot.space.deletingAt ||
    !member ||
    (query.modelAccess ? !(await query.modelAccess(scope)) : false);
  const [computed, records, accountRecords] = await Promise.all([
    readGoalStatuses(db, {
      spaceId: bot.spaceId,
      botId: bot.id,
      now,
      stallMinutes: settings.stallMinutes,
      readHubStatuses: query.readHubStatuses,
    }),
    readNudgeRecords(db, {
      spaceId: bot.spaceId,
      botIds: [bot.id],
      since: new Date(now.getTime() - NUDGE_RECORDS_LOOKBACK_MS),
    }),
    readAccountNudgeRecords(db, bot.userId, now),
  ]);
  const pendingAsk = recentBotMessages.some((message) =>
    storedMessageBlocks(message).some(
      (block) =>
        block.kind === "ask" && block.status === "pending" && !block.expired && !block.dismissed,
    ),
  );
  const goals = new Map(
    computed.goals.map(({ item, link, goal }) => [item.id, nudgeGoalInput(item, link, goal)]),
  );
  return {
    bot: { id: bot.id, spaceId: bot.spaceId, userId: bot.userId, threadId: bot.thread.id },
    settings,
    goals,
    input: {
      bot: {
        enabled: query.enabled,
        autoNudge: botSettings?.autoNudge ?? true,
        unavailable,
        busy: !!busyRun,
        pendingAsk,
        lastOwnerMessageAt: ownerMessageAt,
      },
      settings,
      goals: [...goals.values()],
      records,
      accountRecords,
    },
  };
}
