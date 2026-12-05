import type {
  BotGoalRow,
  GoalHubTask,
  GoalMark,
  GoalReason,
  GoalRowStatus,
  GoalStatus,
  HubTaskState,
} from "@rakazo/contracts/fork";
import { GOAL_STATUSES } from "@rakazo/contracts/fork";
import { hubTaskIdsOf } from "./goal-links.js";

/** Default stall threshold before a goal is due for an automatic nudge (D1). */
export const DEFAULT_STALL_MINUTES = 120;

/** The run trigger a nudge starts (PR 4). Its own closing reply is not progress. */
export const GOAL_NUDGE_TRIGGER = "goal_nudge";

/** What the hub says about one task. Without hub status (PR 3) every task is `unknown`. */
export type HubTaskStatus = {
  state: HubTaskState;
  needsHuman: boolean;
  willStartAt: Date | null;
  runningSessions: number;
  lastProgressAt: Date | null;
  url: string | null;
};

/** The run a goal is attributed to: its `lastRunId`, or the nudge that started it. */
export type GoalRun = {
  status: string;
  trigger: string;
  wakeAt: Date | null;
  completedAt: Date | null;
  /** It posted an `ask` block still pending (not answered, expired or dismissed). */
  pendingAsk: boolean;
  /** Another bot it messaged has not returned an outcome yet. */
  awaitingBot: boolean;
  /** A cloud agent it started is still running and will wake the bot when it ends. */
  cloudAgentFollowUp: boolean;
};

export type GoalStatusInput = {
  item: {
    title: string;
    notes: string;
    status: "open" | "parked";
    updatedAt: Date;
  };
  links: { hubTaskIds: string[] } | null;
  run: GoalRun | null;
  /** The bot's active routines; one whose id is in the item's notes is the goal's follow-up. */
  routines: readonly { id: string; nextRunAt: Date | null }[];
  hubStatuses: ReadonlyMap<string, HubTaskStatus>;
  stallMinutes?: number;
};

export type GoalStatusResult = {
  status: GoalRowStatus;
  reason: GoalReason;
  lastProgressAt: Date;
  wakesAt: Date | null;
  lapsesAt: Date | null;
  nudgeAt: Date | null;
  nudgeOff: "unknown_hub_ids" | null;
  hubTasks: Omit<GoalHubTask, "url">[];
};

const WAITING_RUN = new Set(["waiting_input", "waiting_takeover"]);
const WORKING_RUN = new Set(["queued", "leased", "running"]);

const UNKNOWN_HUB: HubTaskStatus = {
  state: "unknown",
  needsHuman: false,
  willStartAt: null,
  runningSessions: 0,
  lastProgressAt: null,
  url: null,
};

const later = (a: Date, b: Date | null) => (b && b > a ? b : a);
const iso = (date: Date) => date.toISOString();

/**
 * One goal's status at `now`. Only explicit waits are Needs you (D7): a run that ended with a
 * plain reply is progress, so a goal left open after "will continue" goes Stalled once nothing
 * will wake the bot. Rules run in order: Needs you, Moving, Waiting, then Stalled (or Parked).
 */
export function goalStatus(input: GoalStatusInput, now: Date): GoalStatusResult {
  const { item, run } = input;
  const found = hubTaskIdsOf(item, input.links);
  const tasks = found.ids.map((id) => ({ id, ...(input.hubStatuses.get(id) ?? UNKNOWN_HUB) }));
  // An id read from notes counts only when the hub knows it: a quoted example cannot change a goal.
  const counted = tasks.filter((task) => !found.fromNotes || task.state !== "unknown");
  const hubTasks = tasks.map(({ id, state }) => ({ id, state, fromNotes: found.fromNotes }));

  let lastProgressAt = item.updatedAt;
  if (run?.completedAt && run.trigger !== GOAL_NUDGE_TRIGGER)
    lastProgressAt = later(lastProgressAt, run.completedAt);
  for (const task of counted) lastProgressAt = later(lastProgressAt, task.lastProgressAt);

  const nudgeOff =
    !found.fromNotes && tasks.length > 0 && tasks.every((task) => task.state === "unknown")
      ? ("unknown_hub_ids" as const)
      : null;
  const stallMs = (input.stallMinutes ?? DEFAULT_STALL_MINUTES) * 60_000;
  const nudgeAt =
    item.status === "open" && !nudgeOff ? new Date(lastProgressAt.getTime() + stallMs) : null;
  const result = (
    status: GoalRowStatus,
    reason: GoalReason,
    wake: { wakesAt: Date | null; lapsesAt: Date | null } = { wakesAt: null, lapsesAt: null },
  ): GoalStatusResult => ({
    status,
    reason,
    lastProgressAt,
    ...wake,
    nudgeAt: status === "stalled" || status === "waiting" ? nudgeAt : null,
    nudgeOff,
    hubTasks,
  });

  const hubNeedsYou = counted.find((task) => task.needsHuman || task.state === "needs_input");
  if (hubNeedsYou) return result("needs_you", { kind: "hub_needs_you", taskId: hubNeedsYou.id });
  if (run && WAITING_RUN.has(run.status)) return result("needs_you", { kind: "run_waiting" });
  if (run?.pendingAsk) return result("needs_you", { kind: "ask_pending" });

  const hubRunning = counted.find((task) => task.runningSessions > 0 || task.state === "running");
  if (hubRunning) return result("moving", { kind: "hub_running", taskId: hubRunning.id });
  const retryAt = run?.status === "queued" && run.wakeAt && run.wakeAt > now ? run.wakeAt : null;
  if (run && WORKING_RUN.has(run.status) && !retryAt)
    return result("moving", { kind: "run_active" });

  const wakes: { at: Date | null; reason: GoalReason }[] = [];
  for (const routine of input.routines)
    if (routine.nextRunAt && routine.nextRunAt > now && item.notes.includes(routine.id))
      wakes.push({
        at: routine.nextRunAt,
        reason: { kind: "follow_up", at: iso(routine.nextRunAt) },
      });
  for (const task of counted)
    if (task.state === "queued" && task.willStartAt && task.willStartAt > now)
      wakes.push({
        at: task.willStartAt,
        reason: { kind: "hub_queued", taskId: task.id, at: iso(task.willStartAt) },
      });
  if (retryAt) wakes.push({ at: retryAt, reason: { kind: "retry", at: iso(retryAt) } });
  if (run?.awaitingBot) wakes.push({ at: null, reason: { kind: "awaiting_bot" } });
  if (run?.cloudAgentFollowUp) wakes.push({ at: null, reason: { kind: "cloud_agent" } });
  if (wakes.length) {
    const timed = wakes.filter((wake): wake is { at: Date; reason: GoalReason } => !!wake.at);
    timed.sort((a, b) => a.at.getTime() - b.at.getTime());
    const first = timed[0] ?? wakes[0]!;
    const untimed = timed.length < wakes.length;
    return result("waiting", first.reason, {
      wakesAt: timed[0]?.at ?? null,
      // Each timed wake fires once; with no untimed wake left, the goal lapses after the last.
      lapsesAt: untimed ? null : timed[timed.length - 1]!.at,
    });
  }

  if (item.status === "parked") return result("parked", { kind: "parked" });
  return result("stalled", { kind: "nothing_scheduled" });
}

/** Whether a goal is due for an automatic nudge at `now` (PR 4 adds the other gates). */
export function goalNudgeDue(
  goal: Pick<GoalStatusResult, "status" | "nudgeAt" | "nudgeOff">,
  now: Date,
): boolean {
  return goal.status === "stalled" && !goal.nudgeOff && !!goal.nudgeAt && goal.nudgeAt <= now;
}

/**
 * The status a served row has at `now`. A Waiting goal whose last timed wake has passed turns
 * Stalled without a server event (nothing fired for it), so clients never poll.
 */
export function goalStatusAt<
  T extends { status: GoalRowStatus; lapsesAt: string | null; itemStatus?: "open" | "parked" },
>(goal: T, now: Date): GoalRowStatus {
  if (goal.status !== "waiting" || !goal.lapsesAt || Date.parse(goal.lapsesAt) > now.getTime())
    return goal.status;
  return goal.itemStatus === "parked" ? "parked" : "stalled";
}

/** Bot-level rows: a bot's active run that is attributed to no goal (never guessed onto one). */
export function botGoalRows(
  activeRuns: readonly { id: string; botId: string; status: string }[],
  goalRunIds: ReadonlySet<string>,
): BotGoalRow[] {
  const rows = new Map<string, BotGoalRow>();
  for (const run of activeRuns) {
    if (goalRunIds.has(run.id)) continue;
    const waiting = WAITING_RUN.has(run.status);
    if (!waiting && !WORKING_RUN.has(run.status)) continue;
    if (rows.get(run.botId)?.status === "needs_you") continue;
    rows.set(
      run.botId,
      waiting
        ? { botId: run.botId, status: "needs_you", reason: "waiting_no_goal" }
        : { botId: run.botId, status: "moving", reason: "working_no_goal" },
    );
  }
  return [...rows.values()];
}

const RANK: Record<GoalRowStatus, number> = {
  needs_you: 0,
  stalled: 1,
  waiting: 2,
  moving: 3,
  parked: 4,
};

/** Worst first (Needs you, Stalled, Waiting, Moving); within a status, oldest progress first. */
export function compareGoals(
  a: { status: GoalRowStatus; lastProgressAt: string },
  b: { status: GoalRowStatus; lastProgressAt: string },
): number {
  return (
    RANK[a.status] - RANK[b.status] || Date.parse(a.lastProgressAt) - Date.parse(b.lastProgressAt)
  );
}

/** A bot's worst status and the count of each, from its badge marks at `now`. */
export function summarizeGoalMarks(
  marks: readonly GoalMark[],
  now: Date,
): { worst: GoalStatus | null; counts: Record<GoalStatus, number> } {
  const counts = Object.fromEntries(GOAL_STATUSES.map((status) => [status, 0])) as Record<
    GoalStatus,
    number
  >;
  for (const mark of marks) {
    const status = goalStatusAt(mark, now);
    if (status !== "parked") counts[status] += 1;
  }
  return { worst: GOAL_STATUSES.find((status) => counts[status] > 0) ?? null, counts };
}
