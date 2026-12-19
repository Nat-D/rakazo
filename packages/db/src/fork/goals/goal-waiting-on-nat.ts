import { waitingOnNatClearedNotice } from "@rakazo/contracts/fork";
import type { PrismaClient } from "../../database/client.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../../database/transaction-retry.js";
import { appendEventInTransaction } from "../../threads/events.js";
import { createThreadMessageInTransaction } from "../../threads/messages.js";

export type ClearedWaitingOnNat = {
  botId: string;
  threadId: string;
  /** The event of the system row, for the thread's live signal; null when nothing was cleared. */
  seq: number | null;
};

/**
 * Nat's "Not waiting on me" (D21): clears the bot's mark on an open goal and, in the same
 * transaction, posts a system row in the bot's chat that quotes the reason, so its next run sees
 * the wait is over. No run starts. A goal without a mark (already cleared, or never marked) is
 * left alone and posts nothing. A clear records the reason and time it cleared and bumps the link
 * version, under the bot thread's lock that link saves also take, so no older bot update can write
 * the mark back. Null when the item is not an open or parked goal in the Space.
 * Only the app calls this, for the bot's owner; bot tools cannot.
 */
export async function clearGoalWaitingOnNat(
  prisma: PrismaClient,
  input: { spaceId: string; itemId: string },
): Promise<ClearedWaitingOnNat | null> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.scratchpadItem.findFirst({
      where: {
        id: input.itemId,
        spaceId: input.spaceId,
        status: { in: ["open", "parked"] },
        bot: { archivedAt: null },
      },
      select: { botId: true, bot: { select: { thread: { select: { id: true } } } } },
    });
    const threadId = item?.bot.thread?.id;
    if (!item || !threadId) return null;
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    const link = await tx.forkGoalLink.findUnique({
      where: { itemId: input.itemId },
      select: { waitingOnNat: true },
    });
    const reason = link?.waitingOnNat;
    if (!reason) return { botId: item.botId, threadId, seq: null };
    await tx.forkGoalLink.update({
      where: { itemId: input.itemId },
      // A bot save that read the mark before this clear compares this version and re-reads.
      data: {
        waitingOnNat: null,
        waitingOnNatSince: null,
        lastClearedReason: reason,
        lastClearedAt: new Date(),
        version: { increment: 1 },
      },
    });
    const blocks = [
      { kind: "meta" as const, text: waitingOnNatClearedNotice(input.itemId, reason) },
    ];
    const message = await createThreadMessageInTransaction(tx, {
      threadId,
      role: "system",
      blocks,
      botId: item.botId,
      markUnread: false,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId,
      botId: item.botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "system", blocks },
    });
    return { botId: item.botId, threadId, seq: event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
