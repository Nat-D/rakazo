/**
 * Fork tables in the space-transfer plan (see `TABLE_PLANS`). A goal link moves with its Space,
 * like the scratchpad item it belongs to. Hub statuses are a cache the destination reads again
 * from its own hub, so they stay behind and go with the Space; the feed cursor is the install's.
 * A bot's auto-nudge setting moves with the bot. Nudge history names runs and messages the
 * destination gives new ids, so it stays behind; a person's nudge settings are their own.
 */
export const FORK_TRANSFER_TABLE_PLANS = {
  fork_goal_links: { space: `"spaceId" = ANY($1)` },
  fork_hub_task_statuses: {
    skip: "a cache of the hub's task statuses, read again on the destination",
    count: `"spaceId" = ANY($1)`,
    leaves: `"spaceId" = ANY($1)`,
  },
  fork_hub_observer_state: { skip: "install-level setting" },
  fork_goal_bot_settings: { space: `"spaceId" = ANY($1)` },
  fork_goal_nudges: {
    skip: "nudge history names the source's runs and messages",
    count: `"spaceId" = ANY($1)`,
    leaves: `"spaceId" = ANY($1)`,
  },
  fork_goal_user_settings: { user: `"userId" = ANY($2)` },
} as const;
