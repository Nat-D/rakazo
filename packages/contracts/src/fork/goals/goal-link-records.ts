import * as z from "zod";
import { Id } from "../../ids.js";

/**
 * A scratchpad item's goal links in an account export, after the items. The run that last
 * touched the item is left out: runs are not exported, so its id would point nowhere.
 */
export const ForkGoalLinkExportRecordSchema = z.object({
  type: z.literal("fork_goal_link"),
  itemId: Id,
  hubTaskIds: z.array(z.string()),
  officeTaskId: z.string().nullable(),
  officeTaskUrl: z.string().nullable(),
  nudgePaused: z.boolean(),
});
export type ForkGoalLinkExportRecord = z.infer<typeof ForkGoalLinkExportRecordSchema>;

/** The fork's record types, spread into the account export's record union. */
export const FORK_ACCOUNT_EXPORT_RECORDS = [ForkGoalLinkExportRecordSchema] as const;
