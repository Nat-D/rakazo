/**
 * Fork tables in the space-transfer plan (see `TABLE_PLANS`). A goal link moves with its Space,
 * like the scratchpad item it belongs to. Hub statuses are a cache the destination reads again
 * from its own hub, so they stay behind and go with the Space; the feed cursor is the install's.
 */
export const FORK_TRANSFER_TABLE_PLANS = {
  fork_goal_links: { space: `"spaceId" = ANY($1)` },
  fork_hub_task_statuses: {
    skip: "a cache of the hub's task statuses, read again on the destination",
    count: `"spaceId" = ANY($1)`,
    leaves: `"spaceId" = ANY($1)`,
  },
  fork_hub_observer_state: { skip: "install-level setting" },
} as const;
