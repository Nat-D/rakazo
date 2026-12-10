import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, IsoDate } from "../../ids.js";
import { forkMcpRpc } from "../mcp/fork-mcp-rpc.js";
import { GoalNudgeStateSchema, goalNudgeRpc } from "./goal-nudges.js";

/** A goal's status, worst first (docs/plans/focus-board.md, "2. Goal status read model"). */
export const GOAL_STATUSES = ["needs_you", "stalled", "waiting", "moving"] as const;
export const GoalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

/**
 * A row's status, worst first. Beyond the badge's statuses: `finished`, an open goal whose linked
 * hub tasks are all done or cancelled with nothing scheduled (D20), and `parked`, a parked goal that
 * nothing else describes. Neither is ever Stalled or nudged, and the badge counts neither.
 */
export const GOAL_ROW_STATUSES = [
  "needs_you",
  "stalled",
  "waiting",
  "finished",
  "moving",
  "parked",
] as const;
export const GoalRowStatusSchema = z.enum(GOAL_ROW_STATUSES);
export type GoalRowStatus = z.infer<typeof GoalRowStatusSchema>;

/** A hub task's state as the hub reports it; `unknown` until hub status is read (PR 3). */
export const HubTaskStateSchema = z.enum([
  "queued",
  "running",
  "needs_input",
  "in_review",
  "testing",
  "pr_open",
  "done",
  "failed",
  "cancelled",
  "unknown",
]);
export type HubTaskState = z.infer<typeof HubTaskStateSchema>;

/** Why a goal has its status. The client words it; times are ISO strings. */
export const GoalReasonSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("hub_needs_you"), taskId: z.string() }),
  z.object({ kind: z.literal("run_waiting") }),
  z.object({ kind: z.literal("ask_pending") }),
  /** The bot marked the goal as waiting on Nat's decision (D21); the row's `waitingOnNat` says why. */
  z.object({ kind: z.literal("waiting_on_nat") }),
  z.object({ kind: z.literal("hub_running"), taskId: z.string() }),
  z.object({ kind: z.literal("run_active") }),
  z.object({ kind: z.literal("follow_up"), at: IsoDate }),
  /** `at` only when the hub knows when the task starts; it never estimates one. */
  z.object({ kind: z.literal("hub_queued"), taskId: z.string(), at: IsoDate.nullable() }),
  z.object({ kind: z.literal("awaiting_bot") }),
  z.object({ kind: z.literal("cloud_agent") }),
  z.object({ kind: z.literal("retry"), at: IsoDate }),
  z.object({ kind: z.literal("nothing_scheduled") }),
  /** The hub itself lists the linked task as stalled. */
  z.object({ kind: z.literal("hub_stalled"), taskId: z.string() }),
  z.object({ kind: z.literal("parked") }),
  /** Every counted linked hub task is done or cancelled and nothing is scheduled (D20). */
  z.object({ kind: z.literal("hub_finished") }),
]);
export type GoalReason = z.infer<typeof GoalReasonSchema>;

export const GoalHubTaskSchema = z.object({
  id: z.string(),
  state: HubTaskStateSchema,
  /** Read from the item's title or notes, not a structured link: only a guess. */
  fromNotes: z.boolean(),
  url: z.string().nullable(),
  /** What the hub adds to the state: its PR is ready to merge, the owner bot must answer, or
   * the hub lists the task as stalled. */
  flag: z.enum(["merge_due", "waiting_on_agent", "stalled"]).nullable().optional(),
  /** The cached status was not confirmed by the hub recently, so the goal's status ignores it. */
  stale: z.boolean().optional(),
});
export type GoalHubTask = z.infer<typeof GoalHubTaskSchema>;

/** A bot's reason, its own text, and when it was set or last changed (D21). */
export const WaitingOnNatSchema = z.object({ reason: z.string(), since: IsoDate });
export type WaitingOnNat = z.infer<typeof WaitingOnNatSchema>;

export const GoalRowSchema = z.object({
  itemId: Id,
  botId: Id,
  title: z.string(),
  itemStatus: z.enum(["open", "parked"]),
  status: GoalRowStatusSchema,
  reason: GoalReasonSchema,
  lastProgressAt: IsoDate,
  /** The earliest thing that will wake the bot for this goal, when it has a time. */
  wakesAt: IsoDate.nullable(),
  /** When a Waiting goal turns Stalled if nothing fires; null when a wake has no time. */
  lapsesAt: IsoDate.nullable(),
  /** When a stalled goal becomes due for an automatic nudge. */
  nudgeAt: IsoDate.nullable(),
  /** Structured hub ids that the hub does not know switch automatic nudges off. */
  nudgeOff: z.enum(["unknown_hub_ids"]).nullable(),
  nudgePaused: z.boolean(),
  nudge: GoalNudgeStateSchema,
  /** The viewer owns the goal's bot, so may nudge it, read its nudge history or pause it. */
  canNudge: z.boolean(),
  hubTasks: z.array(GoalHubTaskSchema),
  officeTaskId: z.string().nullable(),
  officeTaskUrl: z.string().nullable(),
  /** The bot's own mark that the goal waits on Nat's decision (D21), whatever the status. */
  waitingOnNat: WaitingOnNatSchema.nullable(),
});
export type GoalRow = z.infer<typeof GoalRowSchema>;

/** A bot's active run that touched no goal, shown on the bot instead of guessed onto one. */
export const BotGoalRowSchema = z.object({
  botId: Id,
  status: z.enum(["needs_you", "moving"]),
  reason: z.enum(["waiting_no_goal", "working_no_goal"]),
});
export type BotGoalRow = z.infer<typeof BotGoalRowSchema>;

export const GoalsListOutputSchema = z.object({
  goals: z.array(GoalRowSchema),
  botRows: z.array(BotGoalRowSchema),
  /** The stall threshold the times above were computed with. */
  stallMinutes: z.number().int(),
});
export type GoalsListOutput = z.infer<typeof GoalsListOutputSchema>;

/** One open goal or bot-level row, as the badge needs it. */
export const GoalMarkSchema = z.object({
  status: GoalStatusSchema,
  lapsesAt: IsoDate.nullable(),
});
export type GoalMark = z.infer<typeof GoalMarkSchema>;

export const GoalsSummaryOutputSchema = z.object({
  /** The server's Focus board switch. Off means upstream behaviour: clients show nothing. */
  enabled: z.boolean(),
  bots: z.array(z.object({ botId: Id, marks: z.array(GoalMarkSchema) })),
});
export type GoalsSummaryOutput = z.infer<typeof GoalsSummaryOutputSchema>;

/** The fork's RPCs, spread into the app contract. */
export const forkRpc = {
  goals: {
    list: oc.input(z.object({ botId: Id.optional() })).output(GoalsListOutputSchema),
    summary: oc.output(GoalsSummaryOutputSchema),
    setNudgePaused: oc
      .input(z.object({ itemId: Id, paused: z.boolean() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Nat's "Not waiting on me": clears the bot's mark and tells the bot in its chat (D21). */
    clearWaitingOnNat: oc.input(z.object({ itemId: Id })).output(z.object({ ok: z.literal(true) })),
    ...goalNudgeRpc,
  },
  ...forkMcpRpc,
};
