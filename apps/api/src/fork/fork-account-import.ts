import type { AccountExportRecord } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { importForkGoalLink } from "@rakazo/db/fork";
import { readForkEnv } from "./fork-env.js";

type ForkRecord = Extract<AccountExportRecord, { type: "fork_goal_link" }>;

export function isForkAccountRecord(record: AccountExportRecord): record is ForkRecord {
  return record.type === "fork_goal_link";
}

/**
 * Imports a fork record. `newIdOf` maps a source id to the id the import gave it. A record whose
 * item was not imported is skipped, and with the Focus board off nothing is written.
 */
export async function importForkAccountRecord(
  prisma: PrismaClient,
  spaceId: string,
  record: ForkRecord,
  newIdOf: (sourceId: string) => string | undefined,
): Promise<void> {
  if (!readForkEnv().focusBoard) return;
  const itemId = newIdOf(record.itemId);
  if (itemId) await importForkGoalLink(prisma, spaceId, itemId, record);
}
