import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { GoalNudgeKind, ManualNudgeBlock } from "@rakazo/contracts/fork";
import { ClientError } from "@rakazo/core";
import {
  decideAutoNudge,
  forkFocusBoardEnabled,
  manualNudgeBlock,
  readHubObserverConfig,
} from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { memberHasModelAccess, recordAuditEvent, runAsSystem } from "@rakazo/db";
import type { BotNudgeState, ReadHubStatuses, SentGoalNudge } from "@rakazo/db/fork";
import {
  readBotNudgeState,
  readHubTaskStatuses,
  recordGoalNudgeStates,
  sendGoalNudge,
} from "@rakazo/db/fork";
import { modelCreditBillingEnabled } from "../../runs/turn/run-model.js";
import { wakeRun } from "../../runs/wakeups/wake-run.js";
import { goalNudgeNotice, goalNudgePrompt } from "./goal-nudge.prompt.js";
import { requireOwnGoal } from "./goal-owner.js";
import { goalsChanged } from "./goal-signals.js";

/**
 * Goal nudges (docs/plans/focus-board.md, "4. Nudges"): the per-bot check that sends automatic
 * ones, the manual one, and their scheduling. The policy is pure (`@rakazo/core/fork`); this reads
 * its input, sends through one locked transaction, wakes the run and writes the audit.
 */

type Env = Readonly<Record<string, string | undefined>>;

export type GoalNudgeDeps = {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  events?: Partial<Pick<ThreadEvents, "publishSpaceChange" | "notify">>;
  billingEnabled?: boolean;
  env?: Env;
  now?: () => Date;
};

export const GOAL_NUDGE_CHECK_JOB = "fork.goal-nudge-check";

/** The one pending check of a bot, moved to its next nudge time whenever it is scheduled. */
export function goalNudgeCheckJob(botId: string, at: Date, retry?: number): BackgroundJob {
  return {
    name: GOAL_NUDGE_CHECK_JOB,
    payload: retry ? { botId, retry } : { botId },
    availableAt: at,
    replaceKey: `${GOAL_NUDGE_CHECK_JOB}:${botId}`,
  };
}

/** Schedules (or moves) each bot's nudge check; a check that fires early only reschedules. */
export async function scheduleGoalNudgeChecks(
  jobs: Pick<JobPublisher, "enqueue">,
  botIds: Iterable<string>,
  at: Date = new Date(),
): Promise<void> {
  for (const botId of new Set(botIds)) await jobs.enqueue(goalNudgeCheckJob(botId, at));
}

/** Quick re-checks after a nudge lost its race under the lock; the 5-minute sweep covers the rest. */
export const GOAL_NUDGE_MAX_RECHECKS = 4;

/** When to look again after the nudge lost its race (1, 2, 4, then 8 minutes), or null to stop. */
export function goalNudgeRecheckAt(now: Date, retry: number): Date | null {
  if (retry >= GOAL_NUDGE_MAX_RECHECKS) return null;
  return new Date(now.getTime() + 60_000 * 2 ** retry);
}

const enabled = (deps: Pick<GoalNudgeDeps, "env">) =>
  forkFocusBoardEnabled(deps.env ?? process.env);

function readHubStatuses(deps: GoalNudgeDeps): ReadHubStatuses | undefined {
  // Without the hub observer every hub task is unknown, as on the board.
  if (!readHubObserverConfig(deps.env ?? process.env).enabled) return undefined;
  return (spaceId, taskIds) => readHubTaskStatuses(deps.prisma, spaceId, taskIds);
}

async function readState(
  deps: GoalNudgeDeps,
  db: Parameters<typeof readBotNudgeState>[0],
  botId: string,
  now: Date,
): Promise<BotNudgeState | null> {
  const billing = await modelCreditBillingEnabled(deps);
  return readBotNudgeState(db, {
    botId,
    now,
    enabled: enabled(deps),
    readHubStatuses: readHubStatuses(deps),
    // The bot's person pays: a guest's run is decided by their own plan, not the Space's.
    modelAccess: billing ? (scope) => memberHasModelAccess(deps.prisma, scope) : undefined,
  });
}

/** Sends one nudge, re-checking under the thread lock, then wakes the run and audits it. */
async function send(
  deps: GoalNudgeDeps,
  state: BotNudgeState,
  nudge: { kind: GoalNudgeKind; itemId: string; actorUserId?: string },
  stillAllowed: (fresh: BotNudgeState) => boolean,
  now: Date,
): Promise<SentGoalNudge | null> {
  const { bot } = state;
  const goal = state.goals.get(nudge.itemId);
  const stalledSince = goal?.lastProgressAt ?? null;
  const sent = await sendGoalNudge(deps.prisma, {
    spaceId: bot.spaceId,
    botId: bot.id,
    userId: bot.userId,
    threadId: bot.threadId,
    itemId: nudge.itemId,
    kind: nudge.kind,
    actorUserId: nudge.actorUserId,
    stalledSince,
    systemText: goalNudgeNotice(nudge.kind),
    prompt: goalNudgePrompt({
      kind: nudge.kind,
      itemId: nudge.itemId,
      stalledMinutes: stalledSince ? (now.getTime() - stalledSince.getTime()) / 60_000 : 0,
      stalled: goal?.status === "stalled",
    }),
    recheck: async (tx) => {
      const fresh = await readState(deps, tx, bot.id, now);
      return !!fresh && stillAllowed(fresh);
    },
  });
  if (!sent) return null;
  await wakeRun(deps.jobs, sent.runId);
  await deps.events?.notify?.(bot.threadId, sent.seq);
  goalsChanged(deps.events, bot.spaceId);
  await deps.events?.publishSpaceChange?.(bot.spaceId, "runs");
  await recordAuditEvent({
    action: "goal.nudge",
    actor:
      nudge.kind === "manual" && nudge.actorUserId
        ? { type: "user", id: nudge.actorUserId }
        : { type: "system", label: "auto-nudge" },
    spaceId: bot.spaceId,
    target: { type: "bot", id: bot.id },
    runId: sent.runId,
    threadId: bot.threadId,
    metadata: { itemId: nudge.itemId, kind: nudge.kind },
  });
  return sent;
}

/**
 * The `fork.goal-nudge-check` job: sends one automatic nudge if a goal of this bot is due and
 * every gate passes, and otherwise moves the check to the bot's next due time. A sent nudge
 * starts a run, whose end schedules the next check.
 */
export async function checkGoalNudges(
  deps: GoalNudgeDeps,
  botId: string,
  retry = 0,
): Promise<void> {
  if (!enabled(deps)) return;
  await runAsSystem("fork goal nudge check", async () => {
    const now = deps.now?.() ?? new Date();
    const state = await readState(deps, deps.prisma, botId, now);
    if (!state) return;
    const decision = decideAutoNudge(state.input, now);
    if (decision.records.length) {
      await recordGoalNudgeStates(
        deps.prisma,
        { spaceId: state.bot.spaceId, botId, userId: state.bot.userId },
        decision.records,
        now,
      );
      goalsChanged(deps.events, state.bot.spaceId);
    }
    if (decision.action === "nudge") {
      const sent = await send(
        deps,
        state,
        { kind: "auto", itemId: decision.itemId },
        (fresh) => {
          const again = decideAutoNudge(fresh.input, now);
          return again.action === "nudge" && again.itemId === decision.itemId;
        },
        now,
      );
      if (sent) return;
      // Something changed under the lock (a run started, a message arrived): look again soon,
      // backing off, and leave it to a run's end or the sweep once that keeps happening.
      const again = goalNudgeRecheckAt(now, retry);
      if (again) await deps.jobs.enqueue(goalNudgeCheckJob(botId, again, retry + 1));
      return;
    }
    if (decision.checkAt) await scheduleGoalNudgeChecks(deps.jobs, [botId], decision.checkAt);
  });
}

const REFUSALS: Record<ManualNudgeBlock | "not_found", string> = {
  not_found: "Goal not found",
  unavailable: "This bot cannot be nudged now",
  parked: "A parked goal is never nudged",
  busy: "The bot is working or waiting for an answer",
  hub_holds: "A hub task of this goal is waiting on you or will start by itself",
  waiting_on_nat: "The bot marked this goal as waiting on you. Clear that first",
  too_soon: "This goal was just nudged",
};

/** Why a manual nudge was refused; its code is the block, for clients that switch on it. */
export class ManualNudgeRefusedError extends ClientError {
  constructor(readonly block: ManualNudgeBlock | "not_found") {
    super(block === "not_found" ? "NOT_FOUND" : "CONFLICT", REFUSALS[block], `goal_nudge_${block}`);
    this.name = "ManualNudgeRefusedError";
  }
}

/**
 * A person's Nudge button. It ignores the threshold, the backoff, a give-up and every pause (a
 * pause stops Rakazo, not a person), but never lands on a busy bot or a goal a hub task holds.
 * Runs in the caller's tenant context.
 */
export async function nudgeGoalByHand(
  deps: GoalNudgeDeps,
  input: { spaceId: string; itemId: string; actorUserId: string },
): Promise<void> {
  if (!enabled(deps)) throw new ManualNudgeRefusedError("unavailable");
  const now = deps.now?.() ?? new Date();
  // The run is the owner's (their userId, their credits), so only the owner may start one.
  const item = await requireOwnGoal(
    deps.prisma,
    { spaceId: input.spaceId, userId: input.actorUserId },
    input.itemId,
  );
  if (!item) throw new ManualNudgeRefusedError("not_found");
  const state = await readState(deps, deps.prisma, item.botId, now);
  const blockOf = (fresh: BotNudgeState | null): ManualNudgeBlock | "not_found" | null => {
    const goal = fresh?.goals.get(input.itemId);
    if (!fresh || !goal) return "not_found";
    return manualNudgeBlock({ bot: fresh.input.bot, goal, records: fresh.input.records }, now);
  };
  const block = blockOf(state);
  if (block || !state) throw new ManualNudgeRefusedError(block ?? "not_found");
  const sent = await send(
    deps,
    state,
    { kind: "manual", itemId: input.itemId, actorUserId: input.actorUserId },
    (fresh) => blockOf(fresh) === null,
    now,
  );
  // Something changed under the lock: most often a run started meanwhile.
  if (!sent) throw new ManualNudgeRefusedError("busy");
}

/** After a run of a bot ends, its goals' nudge times moved: check them again. */
export async function afterGoalRunEnded(
  deps: Pick<GoalNudgeDeps, "prisma" | "jobs" | "env">,
  run: { botId: string; userId: string },
): Promise<void> {
  if (!enabled(deps)) return;
  // Nothing to schedule while the owner's auto-nudge is off (the default, D2).
  const settings = await deps.prisma.forkGoalUserSettings.findUnique({
    where: { userId: run.userId },
    select: { autoNudge: true },
  });
  if (!settings?.autoNudge) return;
  await scheduleGoalNudgeChecks(deps.jobs, [run.botId]);
}

/** After a person changed a bot's goals in the app: check them again if its owner has auto-nudge on. */
export async function afterGoalsWritten(
  deps: Pick<GoalNudgeDeps, "prisma" | "jobs" | "env">,
  botId: string,
): Promise<void> {
  if (!enabled(deps)) return;
  const bot = await deps.prisma.bot.findUnique({ where: { id: botId }, select: { userId: true } });
  if (bot) await afterGoalRunEnded(deps, { botId, userId: bot.userId });
}

/** Reschedules the checks of every bot with goals in these Spaces, after their hub status moved. */
export async function rescheduleGoalNudgesInSpaces(
  deps: Pick<GoalNudgeDeps, "prisma" | "jobs" | "env">,
  spaceIds: ReadonlySet<string>,
): Promise<void> {
  if (!enabled(deps) || !spaceIds.size) return;
  const links = await runAsSystem("fork goal nudge reschedule", () =>
    deps.prisma.forkGoalLink.findMany({
      where: { spaceId: { in: [...spaceIds] } },
      select: { botId: true },
      distinct: ["botId"],
    }),
  );
  await scheduleGoalNudgeChecks(
    deps.jobs,
    links.map((link) => link.botId),
  );
}

/** The safety net runs at most this often; the keyed job is the main path. */
export const GOAL_NUDGE_SWEEP_INTERVAL_MS = 5 * 60_000;
const SWEEP_PAGE = 100;

/**
 * The 5-minute safety net (`reconcileGoalNudges`): checks every bot with open goals whose owner
 * has auto-nudge on, so a check a crash or an unhooked change (a routine firing or cancelled)
 * left unscheduled still happens. Each check sends when due or moves the bot's job.
 */
export async function reconcileGoalNudges(deps: GoalNudgeDeps): Promise<number> {
  if (!enabled(deps)) return 0;
  const now = deps.now?.() ?? new Date();
  let checked = 0;
  let cursor: string | undefined;
  for (;;) {
    const owners = await deps.prisma.forkGoalUserSettings.findMany({
      where: {
        autoNudge: true,
        OR: [{ nudgePausedUntil: null }, { nudgePausedUntil: { lte: now } }],
        ...(cursor ? { userId: { gt: cursor } } : {}),
      },
      select: { userId: true },
      orderBy: { userId: "asc" },
      take: SWEEP_PAGE,
    });
    if (!owners.length) return checked;
    cursor = owners[owners.length - 1]!.userId;
    let botCursor: string | undefined;
    for (;;) {
      const bots = await deps.prisma.bot.findMany({
        where: {
          userId: { in: owners.map((owner) => owner.userId) },
          archivedAt: null,
          scratchpadItems: { some: { status: "open" } },
          ...(botCursor ? { id: { gt: botCursor } } : {}),
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: SWEEP_PAGE,
      });
      if (!bots.length) break;
      botCursor = bots[bots.length - 1]!.id;
      for (const bot of bots) {
        await checkGoalNudges(deps, bot.id);
        checked += 1;
      }
    }
  }
}

/** The sweep, gated to every 5 minutes on the reconciler's 30 s tick. */
export function createGoalNudgeReconciler(deps: GoalNudgeDeps): () => Promise<void> {
  let lastRun: number | undefined;
  return async () => {
    const now = (deps.now?.() ?? new Date()).getTime();
    if (lastRun !== undefined && now - lastRun < GOAL_NUDGE_SWEEP_INTERVAL_MS) return;
    lastRun = now;
    await runAsSystem("fork goal nudge sweep", () => reconcileGoalNudges(deps));
  };
}

/** The `completeRun` hook: the run's end moved its bot's goal times, so check them again. */
export function forkAfterRunComplete(ctx: {
  deps: Pick<GoalNudgeDeps, "prisma" | "jobs">;
  run: { botId: string; userId: string };
}): Promise<void> {
  return afterGoalRunEnded(ctx.deps, ctx.run);
}

/** After a person changed their nudge settings, their bots in this Space are checked again. */
export async function rescheduleOwnerGoalNudges(
  deps: Pick<GoalNudgeDeps, "prisma" | "jobs" | "env">,
  owner: { spaceId: string; userId: string },
): Promise<void> {
  if (!enabled(deps)) return;
  const bots = await deps.prisma.bot.findMany({
    where: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      archivedAt: null,
      scratchpadItems: { some: { status: "open" } },
    },
    select: { id: true },
  });
  await scheduleGoalNudgeChecks(
    deps.jobs,
    bots.map((bot) => bot.id),
  );
}
