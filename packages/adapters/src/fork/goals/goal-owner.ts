import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

/**
 * Nudges run as, and are billed to, the bot's owner, so only the owner may send one, read a
 * goal's nudge history or pause its nudges. The board itself stays visible to the whole Space.
 * Matches the upstream bot routes: a bot in the Space that is someone else's is FORBIDDEN.
 */
export class NotBotOwnerError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the bot's owner can do this", "goal_nudge_not_owner");
    this.name = "NotBotOwnerError";
  }
}

type Actor = { spaceId: string; userId: string };

/** The bot of a goal in the actor's Space when the actor owns it; null when there is no such goal. */
export async function requireOwnGoal(
  db: Pick<PrismaClient, "scratchpadItem">,
  actor: Actor,
  itemId: string,
): Promise<{ botId: string } | null> {
  const item = await db.scratchpadItem.findFirst({
    where: { id: itemId, spaceId: actor.spaceId },
    select: { botId: true, bot: { select: { userId: true } } },
  });
  if (!item) return null;
  if (item.bot.userId !== actor.userId) throw new NotBotOwnerError();
  return { botId: item.botId };
}

/** True when the bot is in the actor's Space and theirs, false when there is no such bot. */
export async function requireOwnBot(
  db: Pick<PrismaClient, "bot">,
  actor: Actor,
  botId: string,
): Promise<boolean> {
  const bot = await db.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
    select: { userId: true },
  });
  if (!bot) return false;
  if (bot.userId !== actor.userId) throw new NotBotOwnerError();
  return true;
}
