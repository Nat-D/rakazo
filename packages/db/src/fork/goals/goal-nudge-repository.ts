import type { GoalNudgeKind, GoalNudgeRecord, GoalNudgeSettings } from "@rakazo/contracts/fork";
import { GOAL_NUDGE_TRIGGER } from "@rakazo/contracts/fork";
import type {
  GoalNudgeRecordInput,
  GoalStateRecord,
  GoalStatusResult,
  NudgeAccountSettings,
  NudgeGoalInput,
} from "@rakazo/core/fork";
import { DEFAULT_STALL_MINUTES, USER_NUDGE_WINDOW_MS } from "@rakazo/core/fork";
import type { Prisma, PrismaClient } from "../../database/client.js";
import { isUniqueViolation } from "../../database/prisma-errors.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../../database/transaction-retry.js";
import { appendEventInTransaction } from "../../threads/events.js";
import { createThreadMessageInTransaction } from "../../threads/messages.js";

/** Nudge records the policy still counts: three nudges with the longest backoff fit in this. */
export const NUDGE_RECORDS_LOOKBACK_MS = 14 * 24 * 60 * 60_000;
/** Nudge history is kept this long (docs/plans/focus-board.md, "Audit trail"). */
export const GOAL_NUDGE_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const GOAL_NUDGE_NONCE_PREFIX = "fork-goal-nudge";

export type NudgeDb = Pick<
  PrismaClient,
  | "forkGoalNudge"
  | "forkGoalBotSettings"
  | "forkGoalUserSettings"
  | "run"
  | "message"
  | "thread"
  | "bot"
>;

const failedRunIds = async (db: Pick<PrismaClient, "run">, runIds: string[]) =>
  new Set(
    runIds.length
      ? (
          await db.run.findMany({
            where: { id: { in: runIds }, status: "failed" },
            select: { id: true },
          })
        ).map((run) => run.id)
      : [],
  );

async function withRunFailures(
  db: Pick<PrismaClient, "run">,
  rows: {
    itemId: string;
    kind: string;
    outcome: string;
    createdAt: Date;
    runId: string | null;
  }[],
): Promise<GoalNudgeRecordInput[]> {
  const failed = await failedRunIds(
    db,
    rows.flatMap((row) => (row.runId ? [row.runId] : [])),
  );
  return rows.map((row) => ({
    itemId: row.itemId,
    kind: row.kind === "manual" ? "manual" : "auto",
    outcome: row.outcome === "gave_up" || row.outcome === "skipped_limit" ? row.outcome : "sent",
    createdAt: row.createdAt,
    runFailed: !!row.runId && failed.has(row.runId),
  }));
}

const RECORD_SELECT = {
  itemId: true,
  kind: true,
  outcome: true,
  createdAt: true,
  runId: true,
} as const;

/** The nudge records of these bots since `since`, each knowing whether its run failed. */
export async function readNudgeRecords(
  db: Pick<PrismaClient, "forkGoalNudge" | "run">,
  query: { spaceId: string; botIds: readonly string[]; since: Date },
): Promise<GoalNudgeRecordInput[]> {
  if (!query.botIds.length) return [];
  const rows = await db.forkGoalNudge.findMany({
    where: {
      spaceId: query.spaceId,
      botId: { in: [...query.botIds] },
      createdAt: { gt: query.since },
    },
    select: RECORD_SELECT,
    orderBy: { createdAt: "desc" },
  });
  return withRunFailures(db, rows);
}

/** One account's automatic nudge records of the last day, across Spaces, for the daily cap. */
export async function readAccountNudgeRecords(
  db: Pick<PrismaClient, "forkGoalNudge" | "run">,
  userId: string,
  now: Date,
): Promise<GoalNudgeRecordInput[]> {
  const rows = await db.forkGoalNudge.findMany({
    where: {
      userId,
      kind: "auto",
      createdAt: { gt: new Date(now.getTime() - USER_NUDGE_WINDOW_MS) },
    },
    select: RECORD_SELECT,
    orderBy: { createdAt: "desc" },
  });
  return withRunFailures(db, rows);
}

/** When a person last wrote in the bot's own chat. */
export async function lastOwnerMessageAt(
  db: Pick<PrismaClient, "message">,
  botId: string,
): Promise<Date | null> {
  const message = await db.message.findFirst({
    where: { thread: { botId }, role: "user", authorUserId: { not: null } },
    orderBy: { seq: "desc" },
    select: { createdAt: true },
  });
  return message?.createdAt ?? null;
}

/** What the nudge policy needs of one computed goal. */
export function nudgeGoalInput(
  item: { id: string; status: "open" | "parked" },
  link:
    | { nudgePaused: boolean; nudgeGaveUpAt: Date | null; waitingOnNat?: string | null }
    | undefined,
  goal: GoalStatusResult,
): NudgeGoalInput {
  return {
    itemId: item.id,
    itemStatus: item.status,
    status: goal.status,
    lastProgressAt: goal.lastProgressAt,
    progressAt: goal.progressAt,
    nudgeAt: goal.nudgeAt,
    lapsesAt: goal.lapsesAt,
    nudgeOff: goal.nudgeOff,
    nudgePaused: link?.nudgePaused ?? false,
    hubHold: goal.hubHold,
    waitingOnNat: item.status === "open" && !!link?.waitingOnNat,
    gaveUpAt: link?.nudgeGaveUpAt ?? null,
  };
}

/** A person's nudge settings; a missing row means the defaults (auto-nudge off, D2). */
export async function readNudgeAccountSettings(
  db: Pick<PrismaClient, "forkGoalUserSettings">,
  userId: string,
): Promise<NudgeAccountSettings> {
  const row = await db.forkGoalUserSettings.findUnique({ where: { userId } });
  return {
    autoNudge: row?.autoNudge ?? false,
    pausedUntil: row?.nudgePausedUntil ?? null,
    stallMinutes: row?.stallMinutes ?? DEFAULT_STALL_MINUTES,
  };
}

/** Changes the signed-in person's own nudge settings. */
export async function saveNudgeAccountSettings(
  db: Pick<PrismaClient, "forkGoalUserSettings">,
  userId: string,
  change: { autoNudge?: boolean; pausedUntil?: Date | null; stallMinutes?: number },
): Promise<void> {
  const data = {
    ...(change.autoNudge !== undefined ? { autoNudge: change.autoNudge } : {}),
    ...(change.pausedUntil !== undefined ? { nudgePausedUntil: change.pausedUntil } : {}),
    ...(change.stallMinutes !== undefined ? { stallMinutes: change.stallMinutes } : {}),
  };
  await db.forkGoalUserSettings.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
}

/** The Space's bots whose automatic nudges are paused. */
export async function readPausedNudgeBots(
  db: Pick<PrismaClient, "forkGoalBotSettings">,
  spaceId: string,
): Promise<string[]> {
  const rows = await db.forkGoalBotSettings.findMany({
    where: { spaceId, autoNudge: false },
    select: { botId: true },
  });
  return rows.map((row) => row.botId);
}

/** Pauses or resumes one bot's automatic nudges. False when the bot is not in the Space. */
export async function setBotAutoNudge(
  db: Pick<PrismaClient, "bot" | "forkGoalBotSettings">,
  input: { spaceId: string; botId: string; autoNudge: boolean },
): Promise<boolean> {
  const bot = await db.bot.findFirst({
    where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) return false;
  await db.forkGoalBotSettings.upsert({
    where: { botId: input.botId },
    create: { botId: input.botId, spaceId: input.spaceId, autoNudge: input.autoNudge },
    update: { autoNudge: input.autoNudge },
  });
  return true;
}

/** One goal's nudge history, newest first, for the board's popover. */
export async function readGoalNudgeHistory(
  db: Pick<PrismaClient, "forkGoalNudge">,
  query: { spaceId: string; itemId: string },
): Promise<GoalNudgeRecord[]> {
  const rows = await db.forkGoalNudge.findMany({
    where: { spaceId: query.spaceId, itemId: query.itemId },
    select: { id: true, kind: true, outcome: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind === "manual" ? "manual" : "auto",
    outcome: row.outcome === "gave_up" || row.outcome === "skipped_limit" ? row.outcome : "sent",
    at: row.createdAt.toISOString(),
  }));
}

/** The account's settings as the board header shows them. */
export function nudgeSettingsOutput(
  settings: NudgeAccountSettings,
  extra: { capUntil: Date | null; pausedBotIds: string[] },
): GoalNudgeSettings {
  return {
    autoNudge: settings.autoNudge,
    pausedUntil: settings.pausedUntil?.toISOString() ?? null,
    stallMinutes: settings.stallMinutes,
    capUntil: extra.capUntil?.toISOString() ?? null,
    pausedBotIds: extra.pausedBotIds,
  };
}

/**
 * Records the state changes the board shows (a give-up, the daily cap); never a skip per tick. A
 * give-up is also marked on the goal, so it outlives the nudge records it was counted from.
 */
export async function recordGoalNudgeStates(
  prisma: PrismaClient,
  scope: { spaceId: string; botId: string; userId: string },
  records: readonly GoalStateRecord[],
  now: Date,
): Promise<void> {
  if (!records.length) return;
  await prisma.$transaction(async (tx) => {
    await tx.forkGoalNudge.createMany({
      data: records.map((record) => ({
        ...scope,
        itemId: record.itemId,
        kind: "auto",
        outcome: record.outcome,
        createdAt: now,
      })),
    });
    for (const record of records)
      if (record.outcome === "gave_up")
        await tx.forkGoalLink.upsert({
          where: { itemId: record.itemId },
          create: {
            itemId: record.itemId,
            spaceId: scope.spaceId,
            botId: scope.botId,
            nudgeGaveUpAt: now,
          },
          update: { nudgeGaveUpAt: now },
        });
  });
}

/** Removes nudge records older than the retention window. */
export async function pruneGoalNudges(
  db: Pick<PrismaClient, "forkGoalNudge">,
  now: Date,
): Promise<number> {
  const { count } = await db.forkGoalNudge.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - GOAL_NUDGE_RETENTION_MS) } },
  });
  return count;
}

export type SendGoalNudgeInput = {
  spaceId: string;
  botId: string;
  /** The bot's owner: the run is theirs, as every run of their bot is. */
  userId: string;
  threadId: string;
  itemId: string;
  kind: GoalNudgeKind;
  actorUserId?: string;
  stalledSince?: Date | null;
  /** The fixed system row shown in the chat. */
  systemText: string;
  /** The run's task prompt, built from a fixed template and the item id. */
  prompt: string;
  /** Checks again, under the thread lock, that the nudge may still go. */
  recheck: (tx: Prisma.TransactionClient) => Promise<boolean>;
};

export type SentGoalNudge = {
  nudgeId: string;
  runId: string;
  messageId: string;
  /** The thread event that announces the system row. */
  seq: number;
};

/**
 * Sends one nudge, never as a person: a system row and a `goal_nudge` run with no user message,
 * in one transaction that locks the thread first (the order message creation uses), then the
 * owner's nudge cap, and checks again after the locks. The nonces make a second send of the same nudge a no-op, and the run
 * becomes the goal's, so the board shows it Moving at once. Null when nothing was sent.
 */
export async function sendGoalNudge(
  prisma: PrismaClient,
  input: SendGoalNudgeInput,
): Promise<SentGoalNudge | null> {
  try {
    return await sendInTransaction(prisma, input);
  } catch (error) {
    // A concurrent send of the same nudge already holds its nonces.
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

function sendInTransaction(
  prisma: PrismaClient,
  input: SendGoalNudgeInput,
): Promise<SentGoalNudge | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    // The daily cap counts the owner's nudges across all their bots, which the thread lock alone
    // does not serialize: checks of two bots must not both see the last free slot. Always taken
    // after the thread lock, so the order is the same in every send.
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`fork-goal-nudge-cap:${input.userId}`}, 0))::text AS "lock"`;
    if (!(await input.recheck(tx))) return null;
    // The goal's own send counter, not a count of nudge records: records are pruned, the counter
    // never goes down, so a nonce is never reused. Two sends that read the same value are the
    // same logical send, and the nonce lets only one of them through.
    const link = await tx.forkGoalLink.findUnique({
      where: { itemId: input.itemId },
      select: { nudgeSeq: true },
    });
    const nudgeSeq = link?.nudgeSeq ?? 0;
    const nonce = `${GOAL_NUDGE_NONCE_PREFIX}:${input.itemId}:${nudgeSeq}`;
    const existing = await tx.run.findUnique({
      where: { spaceId_clientNonce: { spaceId: input.spaceId, clientNonce: nonce } },
      select: { id: true },
    });
    if (existing) return null;
    const blocks = [{ kind: "meta" as const, text: input.systemText }];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: input.threadId,
      role: "system",
      blocks,
      botId: input.botId,
      clientNonce: nonce,
      markUnread: false,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "system", blocks },
    });
    const task = await tx.task.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        threadId: input.threadId,
        userId: input.userId,
        prompt: input.prompt,
        status: "queued",
      },
      select: { id: true },
    });
    const run = await tx.run.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        threadId: input.threadId,
        taskId: task.id,
        userId: input.userId,
        status: "queued",
        trigger: GOAL_NUDGE_TRIGGER,
        clientNonce: nonce,
      },
      select: { id: true },
    });
    // A manual nudge ends a give-up: automatic nudges may follow it again.
    const sentLink = {
      lastRunId: run.id,
      nudgeSeq: nudgeSeq + 1,
      ...(input.kind === "manual" ? { nudgeGaveUpAt: null } : {}),
    };
    await tx.forkGoalLink.upsert({
      where: { itemId: input.itemId },
      create: { itemId: input.itemId, spaceId: input.spaceId, botId: input.botId, ...sentLink },
      update: sentLink,
    });
    const nudge = await tx.forkGoalNudge.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        itemId: input.itemId,
        userId: input.userId,
        kind: input.kind,
        outcome: "sent",
        runId: run.id,
        messageId: message.id,
        actorUserId: input.kind === "manual" ? (input.actorUserId ?? null) : null,
        stalledSince: input.stalledSince ?? null,
      },
      select: { id: true },
    });
    return { nudgeId: nudge.id, runId: run.id, messageId: message.id, seq: event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
