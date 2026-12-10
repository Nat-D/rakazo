import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  afterGoalsWritten,
  clearWaitingOnNatByHand,
  goalsChanged,
  nudgeGoalByHand,
  readSpaceGoalBoard,
  readSpaceGoalSummary,
  requireOwnBot,
  requireOwnGoal,
  rescheduleOwnerGoalNudges,
  scheduleGoalNudgeChecks,
} from "@rakazo/adapters/fork";
import { ClientError } from "@rakazo/core";
import { dailyCapUntil } from "@rakazo/core/fork";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import {
  nudgeSettingsOutput,
  readAccountNudgeRecords,
  readGoalNudgeHistory,
  readNudgeAccountSettings,
  readPausedNudgeBots,
  saveNudgeAccountSettings,
  setBotAutoNudge,
  setGoalNudgePaused,
} from "@rakazo/db/fork";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "../routes/context.js";
import { readForkEnv } from "./fork-env.js";

type Env = Readonly<Record<string, string | undefined>>;
type Events = Pick<ThreadEvents, "publishSpaceChange"> | undefined;
type Jobs = Pick<JobPublisher, "enqueue"> | undefined;
type WriteDeps = { events?: Events; jobs?: Jobs; prisma?: PrismaClient };
type ActorContext = { context: { actor: { spaceId: string } } };
type Middleware = (
  options: ActorContext & { next: () => Promise<unknown> },
  input: unknown,
  output: unknown,
) => Promise<unknown>;
type UsableProcedure = { use(middleware: Middleware): unknown };
type ScratchpadWrites = Record<"create" | "update" | "remove", UsableProcedure>;

/** The bot of the item a scratchpad write returned, when it returned one. */
function botOfResult(result: unknown): string | undefined {
  const botId = (result as { output?: { botId?: unknown } } | null)?.output?.botId;
  return typeof botId === "string" ? botId : undefined;
}

/**
 * After a scratchpad write from the app succeeds, the goals it shows have changed, and so may the
 * bot's next nudge time when its owner has auto-nudge on.
 */
const signalGoalsChanged =
  ({ events, jobs, prisma }: WriteDeps, env: Env): Middleware =>
  async ({ context, next }) => {
    const result = await next();
    goalsChanged(events, context.actor.spaceId);
    const botId = botOfResult(result);
    if (jobs && prisma && botId)
      await bestEffort(
        "fork.goal_nudge_reschedule",
        afterGoalsWritten({ prisma, jobs, env }, botId),
      );
    return result;
  };

/**
 * The upstream memory routes, with the scratchpad writes also signalling a goal change when the
 * Focus board is on. Each upstream handler runs unchanged.
 */
export function forkWrapMemoryRoutes<T extends { scratchpad: object }>(
  routes: T,
  deps: { deps: WriteDeps },
  env: Env = process.env,
): T {
  if (!readForkEnv(env).focusBoard) return routes;
  const scratchpad = routes.scratchpad as ScratchpadWrites;
  const signal = signalGoalsChanged(deps.deps, env);
  return {
    ...routes,
    scratchpad: {
      ...routes.scratchpad,
      create: scratchpad.create.use(signal),
      update: scratchpad.update.use(signal),
      remove: scratchpad.remove.use(signal),
    },
  };
}

class FocusBoardOffError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Not found");
    this.name = "FocusBoardOffError";
  }
}

class GoalNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Goal not found");
    this.name = "GoalNotFoundError";
  }
}

/**
 * The fork's procedures. With the Focus board off, `goals.summary` answers `enabled: false` and
 * every other goals procedure refuses, so clients show exactly what upstream shows.
 */
export function forkRoutes(ctx: Pick<RouterContext, "deps" | "authed">, env: Env = process.env) {
  const { deps, authed } = ctx;
  const enabled = () => readForkEnv(env).focusBoard;
  return {
    forkMcp: {
      clientSetup: authed.forkMcp.clientSetup.handler(async () => ({
        enabled: readForkEnv(env).mcpClientSetup,
      })),
    },
    goals: {
      list: authed.goals.list.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        // The same read the bots' focus_list tool runs; the bot names stay out of the output.
        const { bots: _bots, ...board } = await readSpaceGoalBoard(
          deps,
          { spaceId: context.actor.spaceId, botId: input.botId, userId: context.actor.userId },
          env,
        );
        return board;
      }),
      summary: authed.goals.summary.handler(async ({ context }) => {
        if (!enabled()) return { enabled: false, bots: [] };
        const bots = await readSpaceGoalSummary(deps, { spaceId: context.actor.spaceId }, env);
        return { enabled: true, bots };
      }),
      setNudgePaused: authed.goals.setNudgePaused.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        if (!(await requireOwnGoal(deps.prisma, context.actor, input.itemId)))
          throw new GoalNotFoundError();
        const saved = await setGoalNudgePaused(deps.prisma, {
          spaceId: context.actor.spaceId,
          itemId: input.itemId,
          paused: input.paused,
        });
        if (!saved) throw new GoalNotFoundError();
        goalsChanged(deps.events, context.actor.spaceId);
        await scheduleGoalNudgeChecks(deps.jobs, [saved.botId]);
        return { ok: true as const };
      }),
      clearWaitingOnNat: authed.goals.clearWaitingOnNat.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        const cleared = await clearWaitingOnNatByHand(
          { prisma: deps.prisma, jobs: deps.jobs, events: deps.events, env },
          {
            spaceId: context.actor.spaceId,
            itemId: input.itemId,
            actorUserId: context.actor.userId,
          },
        );
        if (!cleared) throw new GoalNotFoundError();
        return { ok: true as const };
      }),
      nudge: authed.goals.nudge.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        await nudgeGoalByHand(
          { prisma: deps.prisma, jobs: deps.jobs, events: deps.events, env },
          {
            spaceId: context.actor.spaceId,
            itemId: input.itemId,
            actorUserId: context.actor.userId,
          },
        );
        return { ok: true as const };
      }),
      nudgeHistory: authed.goals.nudgeHistory.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        if (!(await requireOwnGoal(deps.prisma, context.actor, input.itemId)))
          throw new GoalNotFoundError();
        return readGoalNudgeHistory(deps.prisma, {
          spaceId: context.actor.spaceId,
          itemId: input.itemId,
        });
      }),
      nudgeSettings: authed.goals.nudgeSettings.handler(async ({ context }) => {
        if (!enabled()) throw new FocusBoardOffError();
        return nudgeSettingsFor(context.actor);
      }),
      setNudgeSettings: authed.goals.setNudgeSettings.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        await saveNudgeAccountSettings(deps.prisma, context.actor.userId, {
          autoNudge: input.autoNudge,
          pausedUntil:
            input.pausedUntil === undefined
              ? undefined
              : input.pausedUntil === null
                ? null
                : new Date(input.pausedUntil),
          stallMinutes: input.stallMinutes,
        });
        goalsChanged(deps.events, context.actor.spaceId);
        await rescheduleOwnerGoalNudges(
          { prisma: deps.prisma, jobs: deps.jobs, env },
          context.actor,
        );
        return nudgeSettingsFor(context.actor);
      }),
      setBotAutoNudge: authed.goals.setBotAutoNudge.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        if (!(await requireOwnBot(deps.prisma, context.actor, input.botId)))
          throw new GoalNotFoundError();
        const saved = await setBotAutoNudge(deps.prisma, {
          spaceId: context.actor.spaceId,
          botId: input.botId,
          autoNudge: input.autoNudge,
        });
        if (!saved) throw new GoalNotFoundError();
        goalsChanged(deps.events, context.actor.spaceId);
        await scheduleGoalNudgeChecks(deps.jobs, [input.botId]);
        return { ok: true as const };
      }),
    },
  };

  async function nudgeSettingsFor(actor: { spaceId: string; userId: string }) {
    const now = new Date();
    const [settings, records, pausedBotIds] = await Promise.all([
      readNudgeAccountSettings(deps.prisma, actor.userId),
      // The cap counts the person's nudges in every Space, as the job does; only their own rows
      // are read, and only the time the cap lifts leaves this function.
      runAsSystem("fork nudge daily cap", () =>
        readAccountNudgeRecords(deps.prisma, actor.userId, now),
      ),
      readPausedNudgeBots(deps.prisma, actor.spaceId),
    ]);
    return nudgeSettingsOutput(settings, { capUntil: dailyCapUntil(records, now), pausedBotIds });
  }
}
