import { goalsChanged } from "@rakazo/adapters/fork";
import { readForkEnv } from "./fork-env.js";

type ActorContext = { context: { actor: { spaceId: string } } };
type Middleware = (options: ActorContext & { next: () => Promise<unknown> }) => Promise<unknown>;
type UsableProcedure = { use(middleware: Middleware): unknown };
type ScratchpadWrites = Record<"create" | "update" | "remove", UsableProcedure>;

/** After a scratchpad write from the app succeeds, the goals it shows have changed. */
const signalGoalsChanged: Middleware = async ({ context, next }) => {
  const result = await next();
  goalsChanged(context.actor.spaceId);
  return result;
};

/**
 * The upstream memory routes, with the scratchpad writes also signalling a goal change when the
 * Focus board is on. Each upstream handler runs unchanged.
 */
export function forkWrapMemoryRoutes<T extends { scratchpad: object }>(
  routes: T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): T {
  if (!readForkEnv(env).focusBoard) return routes;
  const scratchpad = routes.scratchpad as ScratchpadWrites;
  return {
    ...routes,
    scratchpad: {
      ...routes.scratchpad,
      create: scratchpad.create.use(signalGoalsChanged),
      update: scratchpad.update.use(signalGoalsChanged),
      remove: scratchpad.remove.use(signalGoalsChanged),
    },
  };
}
