import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, IsoDate } from "../../ids.js";

/** Automatic nudges a goal gets without progress before Rakazo gives up on it (D4). */
export const GOAL_NUDGE_MAX_IN_ROW = 3;

/** The stall threshold before an automatic nudge, per user (D1). */
export const STALL_MINUTES_MIN = 30;
export const STALL_MINUTES_MAX = 24 * 60;
export const StallMinutesSchema = z.number().int().min(STALL_MINUTES_MIN).max(STALL_MINUTES_MAX);

/** "Until I resume" is stored as a pause that never ends by itself. */
export const NUDGE_PAUSED_FOREVER = "9999-12-31T00:00:00.000Z";

export const GoalNudgeKindSchema = z.enum(["auto", "manual"]);
export type GoalNudgeKind = z.infer<typeof GoalNudgeKindSchema>;

/**
 * The system row a nudge posts in the bot's chat, one source for the server and its tests. It
 * names no goal; the Focus board's history does.
 */
export const GOAL_NUDGE_NOTICES: Readonly<Record<GoalNudgeKind, string>> = {
  auto: "Auto-nudge: Rakazo asked this bot to continue a stalled goal.",
  manual: "Manual nudge: this bot was asked to continue a goal.",
};

/**
 * The system row Nat's "Not waiting on me" posts in the bot's chat (D21). It quotes the bot's own
 * reason back to it, as data, so its next run knows the wait is over.
 */
export function waitingOnNatClearedNotice(itemId: string, reason: string): string {
  return `Nat cleared "waiting on Nat" on scratchpad item ${itemId} from the Focus board. Your reason was: ${JSON.stringify(reason)}`;
}

/** A nudge sent, or a state change the board shows: given up on a goal, or the daily cap hit. */
export const GoalNudgeOutcomeSchema = z.enum(["sent", "gave_up", "skipped_limit"]);
export type GoalNudgeOutcome = z.infer<typeof GoalNudgeOutcomeSchema>;

/** Why automatic nudges leave this goal alone, whatever the bot and account settings say. */
export const GoalNudgeHoldSchema = z.enum(["goal_paused", "nudge_off", "hub_holds", "gave_up"]);
export type GoalNudgeHold = z.infer<typeof GoalNudgeHoldSchema>;

/** Why the Nudge button is off for this goal right now. */
export const ManualNudgeBlockSchema = z.enum([
  "parked",
  "busy",
  "hub_holds",
  /** The bot marked the goal as waiting on Nat (D21): clear the mark first. */
  "waiting_on_nat",
  "too_soon",
  "unavailable",
]);
export type ManualNudgeBlock = z.infer<typeof ManualNudgeBlockSchema>;

export const GoalNudgeStateSchema = z.object({
  /** Automatic nudges since the goal last made progress (or was nudged by hand). */
  autoInRow: z.number().int().min(0),
  last: z.object({ kind: GoalNudgeKindSchema, at: IsoDate }).nullable(),
  hold: GoalNudgeHoldSchema.nullable(),
  /** Null when Nat can nudge it now. */
  manual: ManualNudgeBlockSchema.nullable(),
});
export type GoalNudgeState = z.infer<typeof GoalNudgeStateSchema>;

export const GoalNudgeSettingsSchema = z.object({
  /** The account's auto-nudge switch; off until Nat turns it on (D2). */
  autoNudge: z.boolean(),
  /** A pause of every automatic nudge until this time. */
  pausedUntil: IsoDate.nullable(),
  stallMinutes: StallMinutesSchema,
  /** The daily cap is reached: automatic nudges wait until this time. */
  capUntil: IsoDate.nullable(),
  /** Bots whose automatic nudges are paused. */
  pausedBotIds: z.array(Id),
});
export type GoalNudgeSettings = z.infer<typeof GoalNudgeSettingsSchema>;

export const GoalNudgeRecordSchema = z.object({
  id: Id,
  kind: GoalNudgeKindSchema,
  outcome: GoalNudgeOutcomeSchema,
  at: IsoDate,
});
export type GoalNudgeRecord = z.infer<typeof GoalNudgeRecordSchema>;

const ok = z.object({ ok: z.literal(true) });

/** The nudge procedures, merged into the fork's `goals` RPCs. */
export const goalNudgeRpc = {
  nudge: oc.input(z.object({ itemId: Id })).output(ok),
  nudgeHistory: oc.input(z.object({ itemId: Id })).output(z.array(GoalNudgeRecordSchema)),
  nudgeSettings: oc.output(GoalNudgeSettingsSchema),
  setNudgeSettings: oc
    .input(
      z.object({
        autoNudge: z.boolean().optional(),
        pausedUntil: IsoDate.nullable().optional(),
        stallMinutes: StallMinutesSchema.optional(),
      }),
    )
    .output(GoalNudgeSettingsSchema),
  setBotAutoNudge: oc.input(z.object({ botId: Id, autoNudge: z.boolean() })).output(ok),
};
