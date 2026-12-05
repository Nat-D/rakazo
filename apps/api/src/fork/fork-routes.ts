import { goalsChanged } from "@rakazo/adapters/fork";
import { ClientError } from "@rakazo/core";
import type { ThreadEvents } from "@rakazo/db";
import type { ReadHubStatuses } from "@rakazo/db/fork";
import {
  goalBoardSummary,
  readGoalBoard,
  readHubTaskStatuses,
  setGoalNudgePaused,
} from "@rakazo/db/fork";
import type { RouterContext } from "../routes/context.js";
import { readForkEnv } from "./fork-env.js";

type Env = Readonly<Record<string, string | undefined>>;
type Events = Pick<ThreadEvents, "publishSpaceChange"> | undefined;
type ActorContext = { context: { actor: { spaceId: string } } };
type Middleware = (options: ActorContext & { next: () => Promise<unknown> }) => Promise<unknown>;
type UsableProcedure = { use(middleware: Middleware): unknown };
type ScratchpadWrites = Record<"create" | "update" | "remove", UsableProcedure>;

/** After a scratchpad write from the app succeeds, the goals it shows have changed. */
const signalGoalsChanged =
  (events: Events): Middleware =>
  async ({ context, next }) => {
    const result = await next();
    goalsChanged(events, context.actor.spaceId);
    return result;
  };

/**
 * The upstream memory routes, with the scratchpad writes also signalling a goal change when the
 * Focus board is on. Each upstream handler runs unchanged.
 */
export function forkWrapMemoryRoutes<T extends { scratchpad: object }>(
  routes: T,
  deps: { deps: { events?: Events } },
  env: Env = process.env,
): T {
  if (!readForkEnv(env).focusBoard) return routes;
  const scratchpad = routes.scratchpad as ScratchpadWrites;
  const signal = signalGoalsChanged(deps.deps.events);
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
  // Without the hub observer configured every hub task stays unknown, exactly as in PR 2, even
  // if cache rows remain from before it was switched off.
  const readHubStatuses = (): ReadHubStatuses | undefined =>
    readForkEnv(env).hubObserver
      ? (spaceId, taskIds) => readHubTaskStatuses(deps.prisma, spaceId, taskIds)
      : undefined;
  return {
    goals: {
      list: authed.goals.list.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        return readGoalBoard(deps.prisma, {
          spaceId: context.actor.spaceId,
          botId: input.botId,
          readHubStatuses: readHubStatuses(),
        });
      }),
      summary: authed.goals.summary.handler(async ({ context }) => {
        if (!enabled()) return { enabled: false, bots: [] };
        const board = await readGoalBoard(deps.prisma, {
          spaceId: context.actor.spaceId,
          readHubStatuses: readHubStatuses(),
        });
        return { enabled: true, bots: goalBoardSummary(board) };
      }),
      setNudgePaused: authed.goals.setNudgePaused.handler(async ({ context, input }) => {
        if (!enabled()) throw new FocusBoardOffError();
        const saved = await setGoalNudgePaused(deps.prisma, {
          spaceId: context.actor.spaceId,
          itemId: input.itemId,
          paused: input.paused,
        });
        if (!saved) throw new GoalNotFoundError();
        goalsChanged(deps.events, context.actor.spaceId);
        return { ok: true as const };
      }),
    },
  };
}
