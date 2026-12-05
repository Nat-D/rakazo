import type { BotGoalRow, GoalRow, GoalRowStatus } from "@rakazo/contracts/fork";
import { goalStatusAt } from "@rakazo/core/fork";
import { Button, buttonVariants, toast } from "@rakazo/ui-web";
import {
  Archive,
  BellOff,
  BellRing,
  CircleCheck,
  CircleDot,
  CirclePause,
  Clock,
  Hand,
  MessageCircle,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { GoalCopy } from "./goal-copy";
import { goalNudgeLine, NudgeButton, NudgeHistory, useNudgeSettings } from "./goal-nudge-controls";
import { NotWaitingOnMeButton, WaitingOnNatReason, waitingOnNatShown } from "./goal-waiting-on-nat";

const STATUS_STYLE: Record<GoalRowStatus, { icon: typeof Hand; className: string }> = {
  needs_you: { icon: Hand, className: "text-warning" },
  stalled: { icon: CirclePause, className: "text-muted-foreground" },
  waiting: { icon: Clock, className: "text-muted-foreground" },
  moving: { icon: CircleDot, className: "text-status-working" },
  finished: { icon: CircleCheck, className: "text-muted-foreground" },
  parked: { icon: Archive, className: "text-faint-foreground" },
};

/** The status with its icon and its name, never colour alone. */
export function GoalStatusChip({
  status,
  copy,
  inRow = true,
}: {
  status: GoalRowStatus;
  copy: GoalCopy;
  /** Rows give the chip one width, so titles line up. */
  inRow?: boolean;
}) {
  const { icon: Icon, className } = STATUS_STYLE[status];
  return (
    <span
      data-goal-status-chip={status}
      className={`inline-flex ${inRow ? "w-full sm:w-24" : ""} shrink-0 items-center gap-1.5 text-body-sm font-medium ${className}`}
    >
      <Icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
      {copy.status[status]}
    </span>
  );
}

/** The status icon alone, for a control that names the status itself (the bot filter chips). */
export function GoalStatusMark({ status, copy }: { status: GoalRowStatus; copy: GoalCopy }) {
  const { icon: Icon, className } = STATUS_STYLE[status];
  return (
    <span data-goal-status-mark={status} title={copy.status[status]} className={className}>
      <Icon className="size-3.5" strokeWidth={2} aria-hidden="true" />
    </span>
  );
}

function Chip({ children, href }: { children: ReactNode; href?: string | null }) {
  const className =
    "inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-label text-muted-foreground";
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${className} hover:bg-accent`}
    >
      {children}
    </a>
  ) : (
    <span className={className}>{children}</span>
  );
}

function useNudgePause() {
  const queries = useSpaceQueries();
  return useSave({
    stale: [queries.goals.list.key(), queries.goals.summary.key()],
    save: (input: { itemId: string; paused: boolean }, rpc) => rpc.goals.setNudgePaused(input),
    onFailed: (error) => toast.error(errorText(error)),
  });
}

/** One goal: status, title, why, how long since it moved, its links and its actions. */
export function GoalRowView({ goal, now, copy }: { goal: GoalRow; now: Date; copy: GoalCopy }) {
  const shown = goalStatusAt(goal, now);
  const pause = useNudgePause();
  const paused = pause.pending && pause.input ? pause.input.paused : goal.nudgePaused;
  const pauseLabel = paused ? copy.resumeNudge : copy.pauseNudge;
  const nudgeLine = goalNudgeLine(goal, useNudgeSettings(), copy, now);
  const waitingOnNat = waitingOnNatShown(goal, shown);
  return (
    <li
      data-goal-row={goal.itemId}
      data-goal-status={shown}
      className="flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-border px-4 py-3 last:border-b-0 sm:flex-nowrap"
    >
      <GoalStatusChip status={shown} copy={copy} />
      <div className="min-w-0 flex-1 space-y-1">
        <p dir="auto" className="truncate text-body font-medium text-foreground">
          {goal.title}
        </p>
        <p className="flex flex-wrap gap-x-3 text-label text-muted-foreground">
          {waitingOnNat ? (
            <WaitingOnNatReason mark={waitingOnNat} now={now} copy={copy} />
          ) : (
            <span>{copy.reason(goal.reason, shown)}</span>
          )}
          <span className="text-faint-foreground">
            {copy.lastProgress(formatRelativeTime(goal.lastProgressAt, now))}
          </span>
          {nudgeLine ? (
            <span data-goal-nudge-state className="text-faint-foreground">
              {nudgeLine}
            </span>
          ) : null}
        </p>
        {goal.hubTasks.length ||
        goal.officeTaskUrl ||
        goal.officeTaskId ||
        goal.nudgeOff ||
        paused ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {goal.hubTasks.map((task) => (
              <Chip key={task.id} href={task.url}>
                <span data-hub-chip={task.id} className="font-medium text-foreground">
                  {task.id}
                </span>
                {copy.hubState[task.state]}
                {task.flag ? `, ${copy.hubFlag[task.flag]}` : null}
                {task.stale ? `, ${copy.hubStale}` : null}
                {task.fromNotes ? `, ${copy.fromNotes}` : null}
              </Chip>
            ))}
            {goal.officeTaskUrl || goal.officeTaskId ? (
              <Chip href={goal.officeTaskUrl}>{goal.officeTaskId ?? copy.officeTask}</Chip>
            ) : null}
            {goal.nudgeOff ? (
              <span className="text-label text-faint-foreground">{copy.nudgeOff}</span>
            ) : null}
            {paused ? (
              <span data-goal-nudge-paused className="text-label text-faint-foreground">
                {copy.nudgePaused}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {goal.canNudge && waitingOnNat ? <NotWaitingOnMeButton goal={goal} copy={copy} /> : null}
        {goal.canNudge ? <NudgeButton goal={goal} copy={copy} /> : null}
        {goal.canNudge && goal.nudge.last ? (
          <NudgeHistory goal={goal} copy={copy} now={now} />
        ) : null}
        {goal.canNudge && goal.itemStatus === "open" ? (
          <IconTooltip label={pauseLabel}>
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground"
              aria-label={pauseLabel}
              aria-pressed={paused}
              disabled={pause.pending}
              onClick={() => pause.run({ itemId: goal.itemId, paused: !paused })}
            >
              {paused ? <BellOff aria-hidden="true" /> : <BellRing aria-hidden="true" />}
            </Button>
          </IconTooltip>
        ) : null}
        <OpenChat botId={goal.botId} copy={copy} />
      </div>
    </li>
  );
}

function OpenChat({ botId, copy }: { botId: string; copy: GoalCopy }) {
  return (
    <IconTooltip label={copy.openChat}>
      <Link
        to={`/app/${botId}`}
        aria-label={copy.openChat}
        className={buttonVariants({
          variant: "ghost",
          size: "icon",
          className: "text-muted-foreground",
        })}
      >
        <MessageCircle aria-hidden="true" />
      </Link>
    </IconTooltip>
  );
}

/** A bot's active run that touched no goal; Open chat goes to its card. */
export function BotGoalRowView({ row, copy }: { row: BotGoalRow; copy: GoalCopy }) {
  return (
    <li
      data-bot-goal-row={row.botId}
      data-goal-status={row.status}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3 last:border-b-0 sm:flex-nowrap"
    >
      <GoalStatusChip status={row.status} copy={copy} />
      <p className="min-w-0 flex-1 text-body text-muted-foreground">{copy.botRow[row.reason]}</p>
      <OpenChat botId={row.botId} copy={copy} />
    </li>
  );
}
