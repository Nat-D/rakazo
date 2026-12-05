import { readHubObserverConfig } from "@rakazo/core/fork";
import type { PrismaClient } from "@rakazo/db";
import type { GoalBoard, ReadHubStatuses } from "@rakazo/db/fork";
import {
  readGoalBoard,
  readGoalSummary,
  readHubTaskStatuses,
  readNudgeAccountSettings,
} from "@rakazo/db/fork";

type Env = Readonly<Record<string, string | undefined>>;
type Deps = { prisma: PrismaClient };

/**
 * The hub cache reader, only when the hub observer is configured. Without it every hub task stays
 * unknown, even if cache rows remain from before it was switched off.
 */
export function hubStatusReader(
  prisma: PrismaClient,
  env: Env = process.env,
): ReadHubStatuses | undefined {
  if (!readHubObserverConfig(env).enabled) return undefined;
  return (spaceId, taskIds) => readHubTaskStatuses(prisma, spaceId, taskIds);
}

/**
 * The Focus board of one Space, as `goals.list` shows it and `focus_list` reads it: the hub
 * statuses when the observer is configured and `userId`'s stall threshold. Both callers run this
 * one function, so the bot's reading and the board cannot disagree. `userId` is the person the
 * board is read for: the signed-in member, or the bot's owner for the tool.
 */
export async function readSpaceGoalBoard(
  deps: Deps,
  query: { spaceId: string; botId?: string; userId: string; now?: Date },
  env: Env = process.env,
): Promise<GoalBoard> {
  const settings = await readNudgeAccountSettings(deps.prisma, query.userId);
  return readGoalBoard(deps.prisma, {
    spaceId: query.spaceId,
    botId: query.botId,
    now: query.now,
    stallMinutes: settings.stallMinutes,
    readHubStatuses: hubStatusReader(deps.prisma, env),
    viewerUserId: query.userId,
  });
}

/** The roster badge's read of one Space, with the same hub composition as the board. */
export function readSpaceGoalSummary(
  deps: Deps,
  query: { spaceId: string },
  env: Env = process.env,
) {
  return readGoalSummary(deps.prisma, {
    spaceId: query.spaceId,
    readHubStatuses: hubStatusReader(deps.prisma, env),
  });
}
