import type {
  GoalNudgeHold,
  GoalNudgeKind,
  GoalNudgeOutcome,
  GoalNudgeState,
  GoalRowStatus,
  ManualNudgeBlock,
} from "@rakazo/contracts/fork";
import { GOAL_NUDGE_MAX_IN_ROW } from "@rakazo/contracts/fork";

/**
 * When Rakazo nudges a stalled goal (docs/plans/focus-board.md, "4. Nudges"). Pure: the caller
 * reads the state, this decides, and every limit is counted from the nudge records alone.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** At most one automatic nudge per bot in this window (D4). */
export const BOT_NUDGE_SPACING_MS = 30 * MINUTE;
/** At most this many automatic nudges per account in a day (D4). */
export const USER_DAILY_NUDGE_CAP = 20;
export const USER_NUDGE_WINDOW_MS = DAY;
/** Two failed nudge runs in a row stop a bot's automatic nudges for this long. */
export const FAILED_NUDGE_BACKOFF_MS = DAY;
/** A manual nudge, at most once per goal in this window, so a double tap sends one. */
export const MANUAL_NUDGE_SPACING_MS = MINUTE;

export type GoalNudgeRecordInput = {
  itemId: string;
  kind: GoalNudgeKind;
  outcome: GoalNudgeOutcome;
  createdAt: Date;
  /** The nudge's run failed. */
  runFailed?: boolean;
};

/** One goal, as its status was computed at `now`. */
export type NudgeGoalInput = {
  itemId: string;
  itemStatus: "open" | "parked";
  status: GoalRowStatus;
  lastProgressAt: Date;
  /** Progress that resets the nudges in a row (a nudge run's own item writes left out). */
  progressAt: Date;
  nudgeAt: Date | null;
  /** When a Waiting goal turns Stalled if nothing fires. */
  lapsesAt: Date | null;
  nudgeOff: "unknown_hub_ids" | null;
  nudgePaused: boolean;
  hubHold: "needs_you" | "will_start" | null;
  /** The bot marked the goal as waiting on Nat's decision (D21). */
  waitingOnNat?: boolean;
  /** When automatic nudges gave up on the goal; kept after the records it was counted from age out. */
  gaveUpAt: Date | null;
};

export type NudgeAccountSettings = {
  autoNudge: boolean;
  pausedUntil: Date | null;
  stallMinutes: number;
};

export type NudgeBotInput = {
  /** The server's Focus board switch. */
  enabled: boolean;
  /** The bot's own auto-nudge setting (per-bot pause). */
  autoNudge: boolean;
  /** Archived bot, paused or deleted Space, or an owner who left the Space or has no model access. */
  unavailable: boolean;
  /** An active or waiting run of the bot (a background helper does not count). */
  busy: boolean;
  /** An `ask` card of the bot still waits on an answer. */
  pendingAsk: boolean;
  /** The last message a person wrote in the bot's chat. */
  lastOwnerMessageAt: Date | null;
};

export type BotNudgeHold =
  | "switch_off"
  | "auto_off"
  | "paused"
  | "bot_paused"
  | "unavailable"
  | "busy"
  | "owner_active"
  | "bot_spacing"
  | "failed_runs"
  | "daily_cap";

export type AutoNudgeInput = {
  bot: NudgeBotInput;
  settings: NudgeAccountSettings;
  goals: readonly NudgeGoalInput[];
  /** This bot's nudge records, any age the goals still count (newest or oldest first). */
  records: readonly GoalNudgeRecordInput[];
  /** The account's automatic nudge records of the last day, across bots. */
  accountRecords: readonly GoalNudgeRecordInput[];
};

export type AutoNudgeDecision =
  | { action: "nudge"; itemId: string; stalledSince: Date; records: GoalStateRecord[] }
  | {
      action: "wait";
      hold: BotNudgeHold | null;
      /** When to check again; null when only an event (a run ending, a setting) can change it. */
      checkAt: Date | null;
      records: GoalStateRecord[];
    };

/** A state change worth a row in the board's history: given up on a goal, or the cap hit. */
export type GoalStateRecord = { itemId: string; outcome: "gave_up" | "skipped_limit" };

const newestFirst = (records: readonly GoalNudgeRecordInput[]) =>
  [...records].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
const isSent = (record: GoalNudgeRecordInput, kind?: GoalNudgeKind) =>
  record.outcome === "sent" && (!kind || record.kind === kind);
const latest = (...dates: (Date | null | undefined)[]) =>
  dates.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);
const earliest = (dates: readonly (Date | null)[]) =>
  dates.reduce<Date | null>((a, b) => (b && (!a || b < a) ? b : a), null);

/** Where one goal stands with automatic nudges, apart from the bot and account settings. */
export type GoalNudgeProgress = {
  /** Automatic nudges sent since progress, a person's message, or a manual nudge. */
  autoInRow: number;
  lastSent: GoalNudgeRecordInput | null;
  gaveUp: boolean;
  /** A give-up is already recorded for this run of nudges. */
  gaveUpRecorded: boolean;
  /** When the next automatic nudge may go, by the goal's own rules; null when none may. */
  dueAt: Date | null;
  hold: GoalNudgeHold | null;
};

export function goalNudgeProgress(
  goal: NudgeGoalInput,
  records: readonly GoalNudgeRecordInput[],
  context: { stallMinutes: number; lastOwnerMessageAt: Date | null },
): GoalNudgeProgress {
  const own = newestFirst(records.filter((record) => record.itemId === goal.itemId));
  const lastManual = own.find((record) => isSent(record, "manual"));
  const resetAt = latest(goal.progressAt, context.lastOwnerMessageAt, lastManual?.createdAt);
  const since = own.filter((record) => !resetAt || record.createdAt > resetAt);
  const autos = since.filter((record) => isSent(record, "auto"));
  const autoInRow = autos.length;
  // A give-up holds until progress, a person's message or a manual nudge (which clears it), even
  // once the nudges it was counted from are no longer read.
  const gaveUpMarked = !!goal.gaveUpAt && (!resetAt || goal.gaveUpAt > resetAt);
  const gaveUp = gaveUpMarked || autoInRow >= GOAL_NUDGE_MAX_IN_ROW;
  const hold: GoalNudgeHold | null = goal.nudgePaused
    ? "goal_paused"
    : goal.nudgeOff
      ? "nudge_off"
      : goal.hubHold
        ? "hub_holds"
        : gaveUp
          ? "gave_up"
          : null;
  const lastSent = own.find((record) => isSent(record)) ?? null;
  const base: Omit<GoalNudgeProgress, "dueAt"> = {
    autoInRow,
    lastSent,
    gaveUp,
    gaveUpRecorded: gaveUpMarked,
    hold,
  };
  // Parked goals are never nudged (D8); Needs you, Moving and the like are not stalls.
  if (hold || goal.itemStatus !== "open") return { ...base, dueAt: null };
  const stallMs = context.stallMinutes * MINUTE;
  // Backoff: the threshold, then twice it, then four times it after each nudge in a row.
  const spacedUntil = autos[0]
    ? new Date(autos[0].createdAt.getTime() + stallMs * 2 ** autoInRow)
    : null;
  if (goal.status === "stalled") return { ...base, dueAt: latest(goal.nudgeAt, spacedUntil) };
  // A Waiting goal turns Stalled when its last wake passes without firing.
  if (goal.status === "waiting" && goal.lapsesAt)
    return { ...base, dueAt: latest(goal.lapsesAt, goal.nudgeAt, spacedUntil) };
  return { ...base, dueAt: null };
}

/** The bot-wide limits counted from its records: spacing and two failed nudge runs in a row. */
function botLimit(
  records: readonly GoalNudgeRecordInput[],
  now: Date,
): { hold: BotNudgeHold; until: Date } | null {
  const autos = newestFirst(records).filter((record) => isSent(record, "auto"));
  const [last, before] = autos;
  if (last?.runFailed && before?.runFailed) {
    const until = new Date(last.createdAt.getTime() + FAILED_NUDGE_BACKOFF_MS);
    if (until > now) return { hold: "failed_runs", until };
  }
  if (last) {
    const until = new Date(last.createdAt.getTime() + BOT_NUDGE_SPACING_MS);
    if (until > now) return { hold: "bot_spacing", until };
  }
  return null;
}

/** When the account's daily cap lets the next automatic nudge go, or null while under it. */
export function dailyCapUntil(
  accountRecords: readonly GoalNudgeRecordInput[],
  now: Date,
): Date | null {
  const windowStart = now.getTime() - USER_NUDGE_WINDOW_MS;
  const sent = newestFirst(accountRecords).filter(
    (record) => isSent(record, "auto") && record.createdAt.getTime() > windowStart,
  );
  if (sent.length < USER_DAILY_NUDGE_CAP) return null;
  // The oldest send that keeps the count at the cap leaves the window first.
  return new Date(sent[USER_DAILY_NUDGE_CAP - 1]!.createdAt.getTime() + USER_NUDGE_WINDOW_MS);
}

/** Account and bot settings that stop automatic nudges before any goal is looked at. */
function settingsHold(
  input: Pick<AutoNudgeInput, "bot" | "settings">,
  now: Date,
): { hold: BotNudgeHold; checkAt: Date | null } | null {
  const { bot, settings } = input;
  if (!bot.enabled) return { hold: "switch_off", checkAt: null };
  if (!settings.autoNudge) return { hold: "auto_off", checkAt: null };
  if (settings.pausedUntil && settings.pausedUntil > now)
    return { hold: "paused", checkAt: settings.pausedUntil };
  if (!bot.autoNudge) return { hold: "bot_paused", checkAt: null };
  if (bot.unavailable) return { hold: "unavailable", checkAt: null };
  return null;
}

/**
 * Whether to nudge one of this bot's goals now and which, or when to look again. One goal per
 * nudge: the stalled goal with the oldest progress. A run, a pending question or a person's
 * recent message holds every goal; the limits (per bot, per account, failed runs) come last.
 */
export function decideAutoNudge(input: AutoNudgeInput, now: Date): AutoNudgeDecision {
  const blocked = settingsHold(input, now);
  if (blocked) return { action: "wait", ...blocked, records: [] };
  const { bot, settings } = input;
  const context = {
    stallMinutes: settings.stallMinutes,
    lastOwnerMessageAt: bot.lastOwnerMessageAt,
  };
  const records: GoalStateRecord[] = [];
  const due: { goal: NudgeGoalInput; dueAt: Date }[] = [];
  for (const goal of input.goals) {
    const progress = goalNudgeProgress(goal, input.records, context);
    if (
      progress.gaveUp &&
      !progress.gaveUpRecorded &&
      goal.itemStatus === "open" &&
      goal.status === "stalled"
    )
      records.push({ itemId: goal.itemId, outcome: "gave_up" });
    if (progress.dueAt) due.push({ goal, dueAt: progress.dueAt });
  }
  // A run ending or an answer reschedules the check, so there is nothing to time here.
  if (bot.busy || bot.pendingAsk) return { action: "wait", hold: "busy", checkAt: null, records };
  const ready = due
    .filter((entry) => entry.dueAt <= now)
    .sort((a, b) => a.goal.lastProgressAt.getTime() - b.goal.lastProgressAt.getTime());
  const nextDue = earliest(due.map((entry) => entry.dueAt));
  if (!ready.length) return { action: "wait", hold: null, checkAt: nextDue, records };
  const ownerQuietUntil = bot.lastOwnerMessageAt
    ? new Date(bot.lastOwnerMessageAt.getTime() + settings.stallMinutes * MINUTE)
    : null;
  if (ownerQuietUntil && ownerQuietUntil > now)
    return { action: "wait", hold: "owner_active", checkAt: ownerQuietUntil, records };
  const limit = botLimit(input.records, now);
  if (limit) return { action: "wait", hold: limit.hold, checkAt: limit.until, records };
  const capUntil = dailyCapUntil(input.accountRecords, now);
  if (capUntil) {
    const latestSent = newestFirst(input.accountRecords).find((record) => isSent(record, "auto"));
    const capRecorded = input.accountRecords.some(
      (record) =>
        record.outcome === "skipped_limit" &&
        (!latestSent || record.createdAt >= latestSent.createdAt),
    );
    if (!capRecorded) records.push({ itemId: ready[0]!.goal.itemId, outcome: "skipped_limit" });
    return { action: "wait", hold: "daily_cap", checkAt: capUntil, records };
  }
  const chosen = ready[0]!.goal;
  return { action: "nudge", itemId: chosen.itemId, stalledSince: chosen.lastProgressAt, records };
}

export type ManualNudgeInput = {
  bot: Pick<NudgeBotInput, "enabled" | "unavailable" | "busy" | "pendingAsk">;
  goal: Pick<NudgeGoalInput, "itemId" | "itemStatus" | "hubHold" | "waitingOnNat">;
  records: readonly GoalNudgeRecordInput[];
};

/**
 * Why Nat cannot nudge this goal by hand now, or null when he can. A manual nudge ignores the
 * threshold, the backoff, a give-up and every pause (a pause stops Rakazo, not Nat), but never
 * lands on a busy bot, a pending question, a goal a hub task holds, or one the bot marked as
 * waiting on Nat (D21: Nat clears the mark instead).
 */
export function manualNudgeBlock(input: ManualNudgeInput, now: Date): ManualNudgeBlock | null {
  const { bot, goal } = input;
  if (!bot.enabled || bot.unavailable) return "unavailable";
  if (goal.itemStatus !== "open") return "parked";
  if (bot.busy || bot.pendingAsk) return "busy";
  if (goal.hubHold) return "hub_holds";
  if (goal.waitingOnNat) return "waiting_on_nat";
  const recent = input.records.some(
    (record) =>
      record.itemId === goal.itemId &&
      isSent(record) &&
      now.getTime() - record.createdAt.getTime() < MANUAL_NUDGE_SPACING_MS,
  );
  return recent ? "too_soon" : null;
}

/** What the board row shows about nudges. */
export function goalNudgeState(
  goal: NudgeGoalInput,
  bot: ManualNudgeInput["bot"] & Pick<NudgeBotInput, "lastOwnerMessageAt">,
  records: readonly GoalNudgeRecordInput[],
  stallMinutes: number,
  now: Date,
): GoalNudgeState {
  const progress = goalNudgeProgress(goal, records, {
    stallMinutes,
    lastOwnerMessageAt: bot.lastOwnerMessageAt,
  });
  return {
    autoInRow: progress.autoInRow,
    last: progress.lastSent
      ? { kind: progress.lastSent.kind, at: progress.lastSent.createdAt.toISOString() }
      : null,
    hold: progress.hold,
    manual: manualNudgeBlock({ bot, goal, records }, now),
  };
}
