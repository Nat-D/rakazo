import type { ThreadEvents } from "@rakazo/db";
import { recordAuditEvent } from "@rakazo/db";
import { clearGoalWaitingOnNat } from "@rakazo/db/fork";
import type { GoalNudgeDeps } from "./goal-nudge.js";
import { afterGoalsWritten } from "./goal-nudge.js";
import { requireOwnGoal } from "./goal-owner.js";
import { goalsChanged } from "./goal-signals.js";

type Deps = Pick<GoalNudgeDeps, "prisma" | "jobs" | "env"> & {
  events?: Partial<Pick<ThreadEvents, "publishSpaceChange" | "notify">>;
};

/**
 * Nat's "Not waiting on me" (D21), for the bot's owner only: clears the bot's mark, posts the
 * system row that tells the bot, and lets the goal be checked for nudges again. Starts no run:
 * the bot reads the row on its next one. False when there is no such goal.
 */
export async function clearWaitingOnNatByHand(
  deps: Deps,
  input: { spaceId: string; itemId: string; actorUserId: string },
): Promise<boolean> {
  const own = await requireOwnGoal(
    deps.prisma,
    { spaceId: input.spaceId, userId: input.actorUserId },
    input.itemId,
  );
  if (!own) return false;
  const cleared = await clearGoalWaitingOnNat(deps.prisma, input);
  if (!cleared) return false;
  goalsChanged(deps.events, input.spaceId);
  if (cleared.seq === null) return true;
  await deps.events?.notify?.(cleared.threadId, cleared.seq);
  await recordAuditEvent({
    action: "goal.waiting_on_nat_cleared",
    actor: { type: "user", id: input.actorUserId },
    spaceId: input.spaceId,
    target: { type: "bot", id: cleared.botId },
    threadId: cleared.threadId,
    metadata: { itemId: input.itemId },
  });
  await afterGoalsWritten(deps, cleared.botId);
  return true;
}
