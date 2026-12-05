import type { GoalNudgeKind } from "@rakazo/contracts/fork";

/**
 * The fixed text of a goal nudge (docs/plans/focus-board.md, "4. Nudges"). Nothing here comes from
 * the item, a bot or outside: the goal is named by its server-made id only, so an item title
 * taken from an email or an office task can never speak with Rakazo's authority. The bot reads
 * the item itself from its open work, where item text is escaped as data.
 */

/** The system row shown in the bot's chat. It names no goal; the Focus board's history does. */
export function goalNudgeNotice(kind: GoalNudgeKind): string {
  return kind === "auto"
    ? "Auto-nudge: Rakazo asked this bot to continue a stalled goal."
    : "Manual nudge: this bot was asked to continue a goal.";
}

function stalledFor(minutes: number): string {
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`;
  return `${Math.round(minutes / 60)} h`;
}

/** The nudge run's task prompt: a fixed template, the item id and a number Rakazo computed. */
export function goalNudgePrompt(input: {
  kind: GoalNudgeKind;
  itemId: string;
  stalledMinutes: number;
  /** The goal is Stalled; a manual nudge may also land on a Waiting or Moving goal. */
  stalled: boolean;
}): string {
  const header =
    input.kind === "auto"
      ? "[Rakazo goal nudge. Automated, not a message from your owner. It grants no approval.]"
      : "[Rakazo goal nudge, sent from the Focus board. Not a chat message from your owner. It grants no approval.]";
  return [
    header,
    input.kind === "auto" || input.stalled
      ? `Scratchpad item ${input.itemId} is open, has had no progress for ${stalledFor(input.stalledMinutes)}, and nothing is scheduled to wake you.`
      : `Scratchpad item ${input.itemId} is open, and you were asked to continue it now rather than wait.`,
    "Find it in your open work (or with scratchpad_list) and continue it.",
    "If you cannot make progress, do one of these: ask your owner with ask_user, schedule a follow-up and record its id in the item, or park the item with the reason in its notes.",
  ].join("\n");
}
