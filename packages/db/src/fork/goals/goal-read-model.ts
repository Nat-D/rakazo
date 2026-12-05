import type { GoalRow, GoalsListOutput, GoalsSummaryOutput } from "@rakazo/contracts/fork";
import type { GoalRun, GoalStatusResult, HubTaskStatus } from "@rakazo/core/fork";
import {
  botGoalRows,
  compareGoals,
  DEFAULT_STALL_MINUTES,
  goalNudgeState,
  goalStatus,
  hubTaskIdsOf,
} from "@rakazo/core/fork";
import type { PrismaClient } from "../../database/client.js";
import { Prisma } from "../../database/client.js";
import { storedMessageBlocks } from "../../threads/message-blocks.js";
import { activeRunSelection } from "../../threads/thread-listing.js";
import type { NudgeDb } from "./goal-nudge-repository.js";
import {
  lastOwnerMessageAt,
  NUDGE_RECORDS_LOOKBACK_MS,
  nudgeGoalInput,
  readNudgeRecords,
} from "./goal-nudge-repository.js";

/** Reads the hub's cached status of these task ids; absent ids are unknown. Empty until PR 3. */
export type ReadHubStatuses = (
  spaceId: string,
  taskIds: readonly string[],
) => Promise<ReadonlyMap<string, HubTaskStatus>>;

const noHubStatuses: ReadHubStatuses = async () => new Map();

export type GoalBoardQuery = {
  spaceId: string;
  botId?: string;
  now?: Date;
  stallMinutes?: number;
  readHubStatuses?: ReadHubStatuses;
  /** The person reading the board: only a bot's owner may nudge its goals. */
  viewerUserId?: string;
};

export type GoalDb = Pick<
  PrismaClient,
  "bot" | "scratchpadItem" | "forkGoalLink" | "run" | "message" | "routine" | "cloudAgent"
>;

const iso = (date: Date | null) => date?.toISOString() ?? null;

type StoredLink = {
  itemId: string;
  hubTaskIds: string[];
  officeTaskId: string | null;
  officeTaskUrl: string | null;
  nudgePaused: boolean;
  nudgeGaveUpAt: Date | null;
  waitingOnNat: string | null;
  waitingOnNatSince: Date | null;
  lastRunId: string | null;
};

/** One goal as computed, before it is shaped for a client. */
export type ComputedGoal = {
  item: { id: string; botId: string; title: string; status: "open" | "parked" };
  link: StoredLink | undefined;
  goal: GoalStatusResult;
};

/** A bot the read covered: the Space's non-archived bots, or the one asked for. */
export type GoalBoardBot = { id: string; name: string };

export type ComputedGoals = {
  goals: ComputedGoal[];
  botIds: string[];
  /** The same bots with their names, from the same query. */
  bots: GoalBoardBot[];
  /** Each bot's owner. */
  ownerOf: ReadonlyMap<string, string>;
  activeRuns: { id: string; botId: string; status: string }[];
  goalRunIds: string[];
  hubStatuses: ReadonlyMap<string, HubTaskStatus>;
};

/**
 * Every open or parked goal of the Space's bots (or one bot), with its status. One bounded query
 * per source, never one per goal; the status is computed in memory (docs/plans/focus-board.md,
 * "Queries").
 */
export async function readGoalStatuses(
  prisma: GoalDb,
  query: GoalBoardQuery,
): Promise<ComputedGoals> {
  const { spaceId } = query;
  const now = query.now ?? new Date();
  const stallMinutes = query.stallMinutes ?? DEFAULT_STALL_MINUTES;
  const bots = await prisma.bot.findMany({
    where: { spaceId, archivedAt: null, ...(query.botId ? { id: query.botId } : {}) },
    select: { id: true, userId: true, name: true },
  });
  const botIds = bots.map((bot) => bot.id);
  const named = bots.map((bot) => ({ id: bot.id, name: bot.name }));
  const ownerOf = new Map(bots.map((bot) => [bot.id, bot.userId]));
  if (botIds.length === 0)
    return {
      goals: [],
      botIds,
      bots: named,
      ownerOf,
      activeRuns: [],
      goalRunIds: [],
      hubStatuses: new Map(),
    };

  const [items, activeRuns, routines] = await Promise.all([
    prisma.scratchpadItem.findMany({
      where: { spaceId, botId: { in: botIds }, status: { in: ["open", "parked"] } },
      select: { id: true, botId: true, title: true, notes: true, status: true, updatedAt: true },
    }),
    prisma.run.findMany({
      where: { spaceId, botId: { in: botIds }, ...activeRunSelection.where },
      select: { id: true, botId: true, status: true },
    }),
    prisma.routine.findMany({
      where: { spaceId, botId: { in: botIds }, active: true, nextRunAt: { gt: now } },
      select: { id: true, botId: true, nextRunAt: true },
    }),
  ]);
  const links = await prisma.forkGoalLink.findMany({
    where: { spaceId, botId: { in: botIds }, itemId: { in: items.map((item) => item.id) } },
    select: {
      itemId: true,
      hubTaskIds: true,
      officeTaskId: true,
      officeTaskUrl: true,
      nudgePaused: true,
      nudgeGaveUpAt: true,
      waitingOnNat: true,
      waitingOnNatSince: true,
      lastRunId: true,
    },
  });
  const linksOf = new Map(links.map((link) => [link.itemId, link]));
  const goalRunIds = [
    ...new Set(links.flatMap((link) => (link.lastRunId ? [link.lastRunId] : []))),
  ];

  const [goalRuns, askMessages, awaitedRuns, cloudAgents] = await Promise.all([
    goalRunIds.length
      ? prisma.run.findMany({
          where: { spaceId, id: { in: goalRunIds } },
          select: {
            id: true,
            status: true,
            trigger: true,
            wakeAt: true,
            completedAt: true,
            createdAt: true,
          },
        })
      : [],
    goalRunIds.length
      ? prisma.message.findMany({
          where: { runId: { in: goalRunIds } },
          select: { id: true, runId: true, blocks: true },
        })
      : [],
    goalRunIds.length
      ? prisma.run.findMany({
          where: {
            trigger: "bot_message",
            botOutcomeReturnedAt: null,
            status: { notIn: ["failed", "cancelled"] },
            delegatedFromRunId: { in: goalRunIds },
          },
          select: { delegatedFromRunId: true },
        })
      : [],
    goalRunIds.length
      ? prisma.cloudAgent.findMany({
          where: {
            spaceId,
            botId: { in: botIds },
            status: "running",
            followup: { not: Prisma.AnyNull },
            messageId: { not: null },
          },
          select: { messageId: true },
        })
      : [],
  ]);
  const runIdOfMessage = new Map(askMessages.map((message) => [message.id, message.runId]));
  const cloudAgentMessageIds = cloudAgents.flatMap((agent) =>
    agent.messageId && !runIdOfMessage.has(agent.messageId) ? [agent.messageId] : [],
  );
  // A cloud agent's card can sit in a message without an ask; find its run as well.
  const cardMessages = cloudAgentMessageIds.length
    ? await prisma.message.findMany({
        where: { id: { in: cloudAgentMessageIds } },
        select: { id: true, runId: true },
      })
    : [];
  for (const message of cardMessages) runIdOfMessage.set(message.id, message.runId);

  const pendingAskRuns = new Set<string>();
  for (const message of askMessages)
    if (
      message.runId &&
      storedMessageBlocks(message).some(
        (block) =>
          block.kind === "ask" && block.status === "pending" && !block.expired && !block.dismissed,
      )
    )
      pendingAskRuns.add(message.runId);
  const awaitingRuns = new Set(awaitedRuns.map((run) => run.delegatedFromRunId));
  const cloudAgentRuns = new Set(
    cloudAgents.map((agent) => (agent.messageId ? runIdOfMessage.get(agent.messageId) : null)),
  );
  const runs = new Map(
    goalRuns.map((run): [string, GoalRun] => [
      run.id,
      {
        status: run.status,
        trigger: run.trigger,
        wakeAt: run.wakeAt,
        completedAt: run.completedAt,
        createdAt: run.createdAt,
        pendingAsk: pendingAskRuns.has(run.id),
        awaitingBot: awaitingRuns.has(run.id),
        cloudAgentFollowUp: cloudAgentRuns.has(run.id),
      },
    ]),
  );

  const hubIds = new Set<string>();
  const hubIdsOf = new Map<string, ReturnType<typeof hubTaskIdsOf>>();
  for (const item of items) {
    const found = hubTaskIdsOf(item, linksOf.get(item.id));
    hubIdsOf.set(item.id, found);
    for (const id of found.ids) hubIds.add(id);
  }
  const hubStatuses = hubIds.size
    ? await (query.readHubStatuses ?? noHubStatuses)(spaceId, [...hubIds])
    : new Map<string, HubTaskStatus>();
  const routinesOf = new Map<string, typeof routines>();
  for (const routine of routines)
    routinesOf.set(routine.botId, [...(routinesOf.get(routine.botId) ?? []), routine]);

  const goals = items.map((item): ComputedGoal => {
    const link = linksOf.get(item.id);
    const status = item.status === "parked" ? "parked" : "open";
    const goal = goalStatus(
      {
        item: { title: item.title, notes: item.notes, status, updatedAt: item.updatedAt },
        links: link ?? null,
        run: (link?.lastRunId && runs.get(link.lastRunId)) || null,
        routines: routinesOf.get(item.botId) ?? [],
        hubStatuses,
        stallMinutes,
      },
      now,
    );
    return { item: { id: item.id, botId: item.botId, title: item.title, status }, link, goal };
  });
  return { goals, botIds, bots: named, ownerOf, activeRuns, goalRunIds, hubStatuses };
}

function waitingOnNatOf(link: StoredLink | undefined): GoalRow["waitingOnNat"] {
  if (!link?.waitingOnNat) return null;
  // Both columns are always written together; the fallback only satisfies the type.
  const since = link.waitingOnNatSince ?? new Date(0);
  return { reason: link.waitingOnNat, since: since.toISOString() };
}

/** The board's rows, and the bots they cover (`goals.list` leaves the bots out of its output). */
export type GoalBoard = GoalsListOutput & { bots: GoalBoardBot[] };

/**
 * Every open or parked goal of the Space's bots, with its status and nudge state, plus a row for
 * each bot whose active run touched no goal.
 */
export async function readGoalBoard(
  prisma: GoalDb & NudgeDb,
  query: GoalBoardQuery,
): Promise<GoalBoard> {
  const now = query.now ?? new Date();
  const stallMinutes = query.stallMinutes ?? DEFAULT_STALL_MINUTES;
  const computed = await readGoalStatuses(prisma, { ...query, now, stallMinutes });
  const { botIds, bots, ownerOf, activeRuns, hubStatuses } = computed;
  if (botIds.length === 0) return { goals: [], botRows: [], stallMinutes, bots };
  const busyBots = new Set(activeRuns.map((run) => run.botId));
  const [records, ownerMessages] = await Promise.all([
    readNudgeRecords(prisma, {
      spaceId: query.spaceId,
      botIds,
      since: new Date(now.getTime() - NUDGE_RECORDS_LOOKBACK_MS),
    }),
    Promise.all(
      botIds.map(async (botId) => [botId, await lastOwnerMessageAt(prisma, botId)] as const),
    ),
  ]);
  const ownerMessageOf = new Map(ownerMessages);
  const goals = computed.goals.map(
    ({ item, link, goal }): GoalRow => ({
      itemId: item.id,
      botId: item.botId,
      title: item.title,
      itemStatus: item.status,
      status: goal.status,
      reason: goal.reason,
      lastProgressAt: goal.lastProgressAt.toISOString(),
      wakesAt: iso(goal.wakesAt),
      lapsesAt: iso(goal.lapsesAt),
      nudgeAt: iso(goal.nudgeAt),
      nudgeOff: goal.nudgeOff,
      nudgePaused: link?.nudgePaused ?? false,
      nudge: goalNudgeState(
        nudgeGoalInput(item, link, goal),
        {
          enabled: true,
          unavailable: false,
          busy: busyBots.has(item.botId),
          // A pending question pauses its run, which counts as busy; the send checks again.
          pendingAsk: false,
          lastOwnerMessageAt: ownerMessageOf.get(item.botId) ?? null,
        },
        records,
        stallMinutes,
        now,
      ),
      canNudge: !!query.viewerUserId && ownerOf.get(item.botId) === query.viewerUserId,
      hubTasks: goal.hubTasks.map((task) => ({
        ...task,
        url: hubStatuses.get(task.id)?.url ?? null,
      })),
      officeTaskId: link?.officeTaskId ?? null,
      officeTaskUrl: link?.officeTaskUrl ?? null,
      waitingOnNat: waitingOnNatOf(link),
    }),
  );
  goals.sort(compareGoals);
  return {
    goals,
    botRows: botGoalRows(activeRuns, new Set(computed.goalRunIds)),
    stallMinutes,
    bots,
  };
}

/** The badge's read: the statuses only, without the nudge state the board rows carry. */
export async function readGoalSummary(
  prisma: GoalDb,
  query: GoalBoardQuery,
): Promise<GoalsSummaryOutput["bots"]> {
  const computed = await readGoalStatuses(prisma, query);
  return goalBoardSummary({
    goals: computed.goals.map(({ item, goal }) => ({
      botId: item.botId,
      itemStatus: item.status,
      status: goal.status,
      lapsesAt: iso(goal.lapsesAt),
    })),
    botRows: botGoalRows(computed.activeRuns, new Set(computed.goalRunIds)),
  });
}

type SummaryRows = {
  goals: readonly Pick<GoalRow, "botId" | "itemStatus" | "status" | "lapsesAt">[];
  botRows: GoalsListOutput["botRows"];
};

/** What the roster badge needs per bot: its open goals' and bot-level rows' statuses. */
export function goalBoardSummary(board: SummaryRows): GoalsSummaryOutput["bots"] {
  const marks = new Map<string, GoalsSummaryOutput["bots"][number]["marks"]>();
  const add = (botId: string, mark: GoalsSummaryOutput["bots"][number]["marks"][number]) =>
    marks.set(botId, [...(marks.get(botId) ?? []), mark]);
  // Parked and finished (D20) goals never show on the badge.
  for (const goal of board.goals)
    if (goal.itemStatus === "open" && goal.status !== "parked" && goal.status !== "finished")
      add(goal.botId, { status: goal.status, lapsesAt: goal.lapsesAt });
  for (const row of board.botRows) add(row.botId, { status: row.status, lapsesAt: null });
  return [...marks].map(([botId, botMarks]) => ({ botId, marks: botMarks }));
}

/**
 * Sets or clears a goal's own nudge pause; null when the item is not in the Space. Only the app
 * calls this; bot tools cannot.
 */
export async function setGoalNudgePaused(
  prisma: Pick<PrismaClient, "scratchpadItem" | "forkGoalLink">,
  input: { spaceId: string; itemId: string; paused: boolean },
): Promise<{ botId: string } | null> {
  const item = await prisma.scratchpadItem.findFirst({
    where: { id: input.itemId, spaceId: input.spaceId, bot: { archivedAt: null } },
    select: { botId: true },
  });
  if (!item) return null;
  await prisma.forkGoalLink.upsert({
    where: { itemId: input.itemId },
    create: {
      itemId: input.itemId,
      spaceId: input.spaceId,
      botId: item.botId,
      nudgePaused: input.paused,
    },
    update: { nudgePaused: input.paused },
  });
  return { botId: item.botId };
}
