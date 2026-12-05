import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  BotGoalRow,
  GoalHubTask,
  GoalReason,
  GoalRowStatus,
  GoalStatus,
  HubTaskState,
} from "@rakazo/contracts/fork";

/** The Focus board's words, kept apart from upstream copy. */
export function useGoalCopy() {
  const { t, i18n } = useLingui();
  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(i18n.locale || "en", { hour: "numeric", minute: "2-digit" });
  const status: Record<GoalRowStatus, string> = {
    needs_you: t`Needs you`,
    stalled: t`Stalled`,
    waiting: t`Waiting`,
    moving: t`Moving`,
    parked: t`Parked`,
  };
  const hubState: Record<HubTaskState, string> = {
    queued: t`queued`,
    running: t`running`,
    needs_input: t`needs input`,
    in_review: t`in review`,
    testing: t`testing`,
    pr_open: t`PR open`,
    done: t`done`,
    failed: t`failed`,
    cancelled: t`cancelled`,
    unknown: t`unknown`,
  };
  const hubFlag: Record<NonNullable<GoalHubTask["flag"]>, string> = {
    merge_due: t`ready to merge`,
    waiting_on_agent: t`bot to answer`,
    stalled: t`stalled`,
  };
  return {
    status,
    hubState,
    hubFlag,
    /** The hub has not confirmed this state lately, so the goal's status ignores it. */
    hubStale: t`out of date`,
    reason(reason: GoalReason, shown: GoalRowStatus): string {
      // A wait that lapsed without anything firing: nothing is left to wake the bot.
      if (shown === "stalled" && reason.kind === "hub_stalled")
        return t`${reason.taskId} stalled on the hub`;
      if (shown === "stalled") return t`Nothing scheduled`;
      switch (reason.kind) {
        case "hub_needs_you":
          return t`${reason.taskId} waiting on you`;
        case "run_waiting":
          return t`Waiting for your answer`;
        case "ask_pending":
          return t`Question waiting for you`;
        case "hub_running":
          return t`${reason.taskId} running`;
        case "run_active":
          return t`Bot working`;
        case "follow_up":
          return t`Follow-up at ${time(reason.at)}`;
        case "hub_queued":
          return reason.at
            ? t`${reason.taskId} starts at ${time(reason.at)}`
            : t`${reason.taskId} queued`;
        case "awaiting_bot":
          return t`Waiting on another bot`;
        case "cloud_agent":
          return t`Cloud agent running`;
        case "retry":
          return t`Retry at ${time(reason.at)}`;
        case "nothing_scheduled":
          return t`Nothing scheduled`;
        case "hub_stalled":
          return t`${reason.taskId} stalled on the hub`;
        case "parked":
          return t`Parked`;
      }
    },
    botRow: {
      waiting_no_goal: t`Waiting on you, no goal linked`,
      working_no_goal: t`Working, no goal linked`,
    } satisfies Record<BotGoalRow["reason"], string>,
    lastProgress: (relative: string) => t`Last progress ${relative}`,
    nudgeOff: t`Nudge off: unknown hub ids`,
    nudgePaused: t`Auto-nudge paused`,
    pauseNudge: t`Pause auto-nudge for this goal`,
    resumeNudge: t`Resume auto-nudge for this goal`,
    fromNotes: t`from notes`,
    officeTask: t`Office task`,
    openChat: t`Open chat`,
    badge(worst: GoalStatus, count: number): string {
      return worst === "needs_you"
        ? t`${plural(count, { one: "# goal needs you", other: "# goals need you" })}. Show goals`
        : t`${plural(count, { one: "# goal stalled", other: "# goals stalled" })}. Show goals`;
    },
  };
}

export type GoalCopy = ReturnType<typeof useGoalCopy>;
