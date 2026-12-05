import type { GoalRow, GoalRowStatus } from "@rakazo/contracts/fork";
import { waitingOnNatAge } from "@rakazo/core/fork";
import { Button, toast } from "@rakazo/ui-web";
import { UserRoundX } from "lucide-react";
import { IconTooltip } from "../../components/IconTooltip";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { GoalCopy } from "./goal-copy";

/** The bot's own waiting-on-Nat mark, when it is what makes the row Needs you (D21). */
export function waitingOnNatShown(goal: GoalRow, shown: GoalRowStatus) {
  return shown === "needs_you" && goal.reason.kind === "waiting_on_nat"
    ? (goal.waitingOnNat ?? null)
    : null;
}

/**
 * "Waiting on Nat: plan PR #31", then how long it has waited, as separate parts of the row's
 * reason line. The reason is the bot's text, shown as data. After 3 days the parts are muted and
 * ask Nat to check the mark still holds; it never turns Stalled by itself.
 */
export function WaitingOnNatReason({
  mark,
  now,
  copy,
}: {
  mark: NonNullable<GoalRow["waitingOnNat"]>;
  now: Date;
  copy: GoalCopy;
}) {
  const age = waitingOnNatAge(mark.since, now);
  const muted = age.checkStillTrue ? "text-faint-foreground" : undefined;
  return (
    <>
      <span
        data-goal-waiting-on-nat
        data-goal-waiting-check={age.checkStillTrue ? "" : undefined}
        className={muted}
      >
        {copy.waitingOnNat.label}: <span dir="auto">{mark.reason}</span>
      </span>
      <span data-goal-waiting-age className={muted}>
        {copy.waitingOnNat.age(age.minutes)}
      </span>
      {age.checkStillTrue ? (
        <span data-goal-waiting-stale className={muted}>
          {copy.waitingOnNat.checkStillTrue}
        </span>
      ) : null}
    </>
  );
}

/** "Not waiting on me": clears the mark; the server tells the bot in its chat. */
export function NotWaitingOnMeButton({ goal, copy }: { goal: GoalRow; copy: GoalCopy }) {
  const queries = useSpaceQueries();
  const clear = useSave({
    stale: [queries.goals.list.key(), queries.goals.summary.key()],
    save: (input: { itemId: string }, rpc) => rpc.goals.clearWaitingOnNat(input),
    onSaved: () => toast.success(copy.waitingOnNat.cleared),
    onFailed: (error) => toast.error(errorText(error)),
  });
  return (
    <IconTooltip label={copy.waitingOnNat.clear}>
      <Button
        variant="ghost"
        size="icon"
        className="text-muted-foreground"
        aria-label={copy.waitingOnNat.clear}
        data-goal-clear-waiting={goal.itemId}
        disabled={clear.pending}
        onClick={() => clear.run({ itemId: goal.itemId })}
      >
        <UserRoundX aria-hidden="true" />
      </Button>
    </IconTooltip>
  );
}
