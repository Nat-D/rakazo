/**
 * Fork tables in the space-transfer plan (see `TABLE_PLANS`). A goal link moves with its Space,
 * like the scratchpad item it belongs to.
 */
export const FORK_TRANSFER_TABLE_PLANS = {
  fork_goal_links: { space: `"spaceId" = ANY($1)` },
} as const;
