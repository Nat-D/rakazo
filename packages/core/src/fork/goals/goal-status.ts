import type {
  BotGoalRow,
  GoalHubTask,
  GoalMark,
  GoalReason,
  GoalRowStatus,
  GoalStatus,
  HubTaskState,
} from "@rakazo/contracts/fork";
import { GOAL_NUDGE_TRIGGER, GOAL_ROW_STATUSES, GOAL_STATUSES } from "@rakazo/contracts/fork";
import { hubTaskIdsOf } from "./goal-links.js";

export { GOAL_NUDGE_TRIGGER };

/** Default stall threshold before a goal is due for an automatic nudge (D1). */
export const DEFAULT_STALL_MINUTES = 120;

/** What the hub says about one task. Without hub status (PR 3 off) every task is `unknown`. */
export type HubTaskStatus = {
  state: HubTaskState;
  /** The hub's Needs-you list shows the task: Nat must act. `needs_input` alone does not mean
   * that, because the owner bot may answer first (`waitingOn: "agent"`). */
  needsHuman: boolean;
  needsHumanReason: "question" | "approval" | "blocked" | "stalled" | null;
  waitingOn: "nat" | "agent" | null;
  /** Its PR is open and the hub's gate passed. */
  mergeDue: boolean;
  /** The hub will start it by itself. */
  willStart: boolean;
  /** When it starts, only when the hub knows; never estimated. */
  waitUntil: Date | null;
  runningSessions: number;
  /** Review or test tasks of its gate that are running now. */
  gateRunning: number;
  lastProgressAt: Date | null;
  url: string | null;
  /** When the hub last confirmed this status (a read of the task, or a complete feed read). */
  confirmedAt?: Date | null;
};

/**
 * A cached status the hub has not confirmed for this long counts as unknown: while the hub is
 * unreachable, a last-seen `running` or `willStart` must not keep a goal Moving or Waiting.
 */
export const HUB_STATUS_STALE_MS = 15 * 60_000;
/** States a task does not leave by itself; their cache rows never go stale. */
const SETTLED_HUB_STATES = new Set<HubTaskState>(["done", "cancelled", "unknown"]);

/** Whether a cached status is too old to count at `now`. */
export function hubStatusStale(task: HubTaskStatus, now: Date): boolean {
  return (
    !SETTLED_HUB_STATES.has(task.state) &&
    !!task.confirmedAt &&
    now.getTime() - task.confirmedAt.getTime() > HUB_STATUS_STALE_MS
  );
}

/** The run a goal is attributed to: its `lastRunId`, or the nudge that started it. */
export type GoalRun = {
  status: string;
  trigger: string;
  wakeAt: Date | null;
  completedAt: Date | null;
  /** When it was queued; a nudge run's own item writes fall between this and its end. */
  createdAt?: Date;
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
  links: { hubTaskIds: string[]; waitingOnNat?: string | null } | null;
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
  /**
   * Progress that resets the automatic nudges in a row: `lastProgressAt` without the goal's own
   * nudge run touching the item, so a bot that only rewrites its notes after a nudge is not
   * counted as moving.
   */
  progressAt: Date;
  /**
   * A linked hub task the goal waits on, whatever the status says: the hub lists it for Nat
   * (`needsHuman`, or `waitingOn: "nat"`), or will start it by itself. Such a goal is never
   * nudged.
   */
  hubHold: "needs_you" | "will_start" | null;
  hubTasks: Omit<GoalHubTask, "url">[];
};

const WAITING_RUN = new Set(["waiting_input", "waiting_takeover"]);
const WORKING_RUN = new Set(["queued", "leased", "running"]);

export const UNKNOWN_HUB_TASK: HubTaskStatus = {
  state: "unknown",
  needsHuman: false,
  needsHumanReason: null,
  waitingOn: null,
  mergeDue: false,
  willStart: false,
  waitUntil: null,
  runningSessions: 0,
  gateRunning: 0,
  lastProgressAt: null,
  url: null,
};

const hubStalled = (task: HubTaskStatus) => task.needsHumanReason === "stalled";

/**
 * A task that is over (D20): `done` (its PR merged or closed, or it had none) or `cancelled`. A
 * `done` task the hub still calls merge-due has an open PR, so it is not over. A stale cache row
 * is already `unknown` here, so it is never over.
 */
const hubTaskOver = (task: HubTaskStatus) =>
  task.state === "cancelled" || (task.state === "done" && !task.mergeDue);

/** The chip's extra word for a task, beside its state. */
function hubFlag(task: HubTaskStatus): GoalHubTask["flag"] {
  if (hubStalled(task)) return "stalled";
  if (task.mergeDue) return "merge_due";
  if (task.state === "needs_input" && task.waitingOn === "agent") return "waiting_on_agent";
  return null;
}

const later = (a: Date, b: Date | null) => (b && b > a ? b : a);
const iso = (date: Date) => date.toISOString();

/**
 * One goal's status at `now`. Only explicit waits are Needs you (D7): a run that ended with a
 * plain reply is progress, so a goal left open after "will continue" goes Stalled once nothing
 * will wake the bot. Rules run in order, the first that holds wins:
 *
 * 1. Needs you, on an explicit wait: the hub lists a linked task for Nat, the goal's run waits
 *    for an answer, its question card is pending, or (D21) the bot marked the open item as
 *    waiting on Nat's decision. A parked item keeps its mark but stays Parked (step 4).
 * 2. Moving: the goal's run or a linked hub task is working.
 * 3. Waiting: something timed or awaited will wake the bot.
 * 4. Parked.
 * 5. Stalled on a task the hub lists as stalled.
 * 6. Finished (D20): every counted hub task done or cancelled.
 * 7. Stalled: nothing scheduled.
 *
 * So a waiting-on-Nat mark beats Moving, Waiting, Finished and Stalled, and it is never nudged.
 */
export function goalStatus(input: GoalStatusInput, now: Date): GoalStatusResult {
  const { item, run } = input;
  const found = hubTaskIdsOf(item, input.links);
  const cached = found.ids.map((id) => {
    const status = input.hubStatuses.get(id);
    return { id, status, stale: !!status && hubStatusStale(status, now) };
  });
  const tasks = cached.map(({ id, status, stale }) => ({
    id,
    ...(status && !stale ? status : UNKNOWN_HUB_TASK),
  }));
  // An id read from notes counts only when the hub knows it: a quoted example cannot change a goal.
  const counted = tasks.filter((task) => !found.fromNotes || task.state !== "unknown");
  // Only structured links can say something will wake the bot (D6): a note is only a guess.
  const linked = found.fromNotes ? [] : counted;
  // A stale chip keeps its last-seen state, marked stale, so Nat sees what the hub said last.
  const hubTasks = cached.map(({ id, status, stale }) => {
    const shown = status ?? UNKNOWN_HUB_TASK;
    return {
      id,
      state: shown.state,
      fromNotes: found.fromNotes,
      flag: stale ? null : hubFlag(shown),
      ...(stale ? { stale: true } : {}),
    };
  });

  let lastProgressAt = item.updatedAt;
  if (run?.completedAt && run.trigger !== GOAL_NUDGE_TRIGGER)
    lastProgressAt = later(lastProgressAt, run.completedAt);
  for (const task of counted) lastProgressAt = later(lastProgressAt, task.lastProgressAt);
  const nudgeWroteItem =
    run?.trigger === GOAL_NUDGE_TRIGGER &&
    !!run.createdAt &&
    item.updatedAt >= run.createdAt &&
    (!run.completedAt || item.updatedAt <= run.completedAt);
  let progressAt = nudgeWroteItem ? new Date(0) : item.updatedAt;
  for (const task of counted) progressAt = later(progressAt, task.lastProgressAt);
  if (run?.completedAt && run.trigger !== GOAL_NUDGE_TRIGGER)
    progressAt = later(progressAt, run.completedAt);
  const hubHold = counted.some(
    (task) => !hubStalled(task) && (task.needsHuman || task.waitingOn === "nat"),
  )
    ? ("needs_you" as const)
    : linked.some((task) => task.willStart && !hubStalled(task))
      ? ("will_start" as const)
      : null;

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
    progressAt,
    hubHold,
    hubTasks,
  });

  // The hub's own Needs-you list decides; a task it lists as stalled is a stall, not a wait on Nat.
  const hubNeedsYou = counted.find((task) => task.needsHuman && !hubStalled(task));
  if (hubNeedsYou) return result("needs_you", { kind: "hub_needs_you", taskId: hubNeedsYou.id });
  if (run && WAITING_RUN.has(run.status)) return result("needs_you", { kind: "run_waiting" });
  if (run?.pendingAsk) return result("needs_you", { kind: "ask_pending" });
  if (item.status === "open" && input.links?.waitingOnNat)
    return result("needs_you", { kind: "waiting_on_nat" });

  const hubRunning = counted.find(
    (task) =>
      !hubStalled(task) &&
      (task.runningSessions > 0 || task.state === "running" || task.gateRunning > 0),
  );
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
  for (const task of linked)
    if (task.willStart && !hubStalled(task)) {
      const at = task.waitUntil && task.waitUntil > now ? task.waitUntil : null;
      wakes.push({ at, reason: { kind: "hub_queued", taskId: task.id, at: at && iso(at) } });
    }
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
  const stalledOnHub = counted.find(hubStalled);
  if (stalledOnHub) return result("stalled", { kind: "hub_stalled", taskId: stalledOnHub.id });
  // D20: nothing left to wait on. Never nudged; Nat or the bot closes the item.
  if (counted.length > 0 && counted.every(hubTaskOver))
    return result("finished", { kind: "hub_finished" });
  return result("stalled", { kind: "nothing_scheduled" });
}

/** Whether a goal is due for an automatic nudge at `now` (PR 4 adds the other gates). */
export function goalNudgeDue(
  goal: Pick<GoalStatusResult, "status" | "nudgeAt" | "nudgeOff">,
  now: Date,
): boolean {
  return goal.status === "stalled" && !goal.nudgeOff && !!goal.nudgeAt && goal.nudgeAt <= now;
}

type HubChip = Pick<GoalHubTask, "state" | "fromNotes" | "flag" | "stale">;

/**
 * D20 read from a row's hub chips, as `goalStatus` counts them: an id from notes the hub does not
 * know is ignored, a stale chip is unknown, and a merge-due or hub-stalled task is not over.
 */
function hubChipsOver(chips: readonly HubChip[]): boolean {
  const counted = chips.filter(
    (chip) => !chip.fromNotes || (chip.state !== "unknown" && !chip.stale),
  );
  return (
    counted.length > 0 &&
    counted.every(
      (chip) => !chip.stale && !chip.flag && (chip.state === "done" || chip.state === "cancelled"),
    )
  );
}

/**
 * The status a served row has at `now`. A Waiting goal whose last timed wake has passed turns
 * Stalled without a server event (nothing fired for it), so clients never poll; Finished instead
 * when every counted hub task is over (D20).
 */
export function goalStatusAt<
  T extends {
    status: GoalRowStatus;
    lapsesAt: string | null;
    itemStatus?: "open" | "parked";
    hubTasks?: readonly HubChip[];
  },
>(goal: T, now: Date): GoalRowStatus {
  if (goal.status !== "waiting" || !goal.lapsesAt || Date.parse(goal.lapsesAt) > now.getTime())
    return goal.status;
  if (goal.itemStatus === "parked") return "parked";
  return goal.hubTasks && hubChipsOver(goal.hubTasks) ? "finished" : "stalled";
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

const RANK = Object.fromEntries(GOAL_ROW_STATUSES.map((status, rank) => [status, rank])) as Record<
  GoalRowStatus,
  number
>;

/**
 * Worst first (Needs you, Stalled, Waiting, Finished, Moving, Parked); within a status, oldest
 * progress first.
 */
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
    if (status !== "parked" && status !== "finished") counts[status] += 1;
  }
  return { worst: GOAL_STATUSES.find((status) => counts[status] > 0) ?? null, counts };
}

/** A waiting-on-Nat mark this old is shown muted, to check it still holds (D21). Never Stalled. */
export const WAITING_ON_NAT_CHECK_AFTER_MS = 3 * 24 * 60 * 60_000;

/** How long a waiting-on-Nat mark has waited at `now`, and whether it is old enough to check. */
export function waitingOnNatAge(
  since: string,
  now: Date,
): { minutes: number; checkStillTrue: boolean } {
  const waited = Math.max(0, now.getTime() - Date.parse(since));
  return {
    minutes: Math.floor(waited / 60_000),
    checkStillTrue: waited >= WAITING_ON_NAT_CHECK_AFTER_MS,
  };
}
