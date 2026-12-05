import { Trans, useLingui } from "@lingui/react/macro";
import type { BotGoalRow, GoalRow, GoalRowStatus } from "@rakazo/contracts/fork";
import { GOAL_ROW_STATUSES, GOAL_STATUSES } from "@rakazo/contracts/fork";
import { compareGoals, goalStatusAt } from "@rakazo/core/fork";
import {
  BotAvatar,
  buttonVariants,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyHeader,
  EmptyTitle,
  Spinner,
  Toggle,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../../pages/shell/app-rail";
import { useGoalClock } from "./focus-state";
import type { GoalCopy } from "./goal-copy";
import { useGoalCopy } from "./goal-copy";
import { BotNudgeMenu, NudgeHeaderControls } from "./goal-nudge-controls";
import { BotGoalRowView, GoalRowView, GoalStatusChip, GoalStatusMark } from "./goal-rows";

type Shown = GoalRow & { shown: GoalRowStatus };
type BotGroup = { botId: string; goals: Shown[]; botRow?: BotGoalRow };

/** Bot groups ordered by their worst row, each with its goals worst first. */
function groupByBot(goals: Shown[], botRows: BotGoalRow[]): BotGroup[] {
  const groups = new Map<string, BotGroup>();
  const group = (botId: string) => {
    const found = groups.get(botId) ?? { botId, goals: [] };
    groups.set(botId, found);
    return found;
  };
  for (const row of botRows.filter((row) => row.status === "needs_you"))
    group(row.botId).botRow = row;
  for (const goal of goals) group(goal.botId).goals.push(goal);
  for (const row of botRows.filter((row) => row.status !== "needs_you"))
    group(row.botId).botRow = row;
  return [...groups.values()];
}

/** Worst first. */
const ROW_ORDER: readonly GoalRowStatus[] = GOAL_ROW_STATUSES;

/** A bot's worst status across its open goals and its bot row; parked when it has only parked ones. */
function worstOf(rows: { status: GoalRowStatus }[]): GoalRowStatus {
  return ROW_ORDER.find((status) => rows.some((row) => row.status === status)) ?? "parked";
}

export type BotChip = { botId: string; worst: GoalRowStatus };

/**
 * The board's rows for a bot filter, read once for every bot so the filter chips list them all.
 * The page and the phone sheet both read through this.
 */
function useFocusBoard(botFilter: string | undefined, hideMoving: boolean) {
  const now = useGoalClock();
  const queries = useSpaceQueries();
  const board = useQuery(queries.goals.list.queryOptions({ input: {} }));
  const bots = useQuery(queries.bots.list.queryOptions()).data ?? [];
  const botOf = (id: string) => bots.find((bot) => bot.id === id);

  const everyGoal = (board.data?.goals ?? [])
    .map((goal): Shown => ({ ...goal, shown: goalStatusAt(goal, now) }))
    .sort((a, b) => compareGoals({ ...a, status: a.shown }, { ...b, status: b.shown }));
  const everyBotRow = board.data?.botRows ?? [];
  const chips = new Map<string, { status: GoalRowStatus }[]>();
  for (const goal of everyGoal) {
    const rows = chips.get(goal.botId) ?? [];
    rows.push({ status: goal.itemStatus === "open" ? goal.shown : "parked" });
    chips.set(goal.botId, rows);
  }
  for (const row of everyBotRow) chips.set(row.botId, [...(chips.get(row.botId) ?? []), row]);
  // A deep link to a bot with no goals still shows which bot is picked.
  if (botFilter && !chips.has(botFilter) && botOf(botFilter)) chips.set(botFilter, []);
  const botChips: BotChip[] = [...chips.entries()]
    .map(([botId, rows]) => ({ botId, worst: worstOf(rows) }))
    .sort((a, b) => ROW_ORDER.indexOf(a.worst) - ROW_ORDER.indexOf(b.worst));

  const all = everyGoal.filter((goal) => !botFilter || goal.botId === botFilter);
  const botRows = everyBotRow.filter((row) => !botFilter || row.botId === botFilter);
  const open = all.filter((goal) => goal.itemStatus === "open");
  const parked = all.filter((goal) => goal.itemStatus === "parked");
  const counts = Object.fromEntries(
    GOAL_STATUSES.map((status) => [
      status,
      open.filter((goal) => goal.shown === status).length +
        botRows.filter((row) => row.status === status).length,
    ]),
  ) as Record<(typeof GOAL_STATUSES)[number], number>;
  const shownOpen = hideMoving ? open.filter((goal) => goal.shown !== "moving") : open;
  const shownBotRows = hideMoving ? botRows.filter((row) => row.status !== "moving") : botRows;
  return {
    board,
    botOf,
    botChips,
    empty: all.length === 0 && botRows.length === 0,
    parked,
    counts,
    groups: groupByBot(shownOpen, shownBotRows),
    grouped: new Set([...open, ...botRows].map((row) => row.botId)).size > 1,
    now,
  };
}

type FocusBoard = ReturnType<typeof useFocusBoard>;

/** The Focus board: every bot goal in the Space, worst first, so a stalled one stands out. */
export function FocusPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const copy = useGoalCopy();
  const [params, setParams] = useSearchParams();
  const botFilter = params.get("bot") ?? undefined;
  const hideMoving = params.get("moving") === "hide";
  const view = useFocusBoard(botFilter, hideMoving);
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        {desktopBridge() ? <WindowChrome className={rail ? "md:hidden" : undefined} /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          <IconTooltip label={t`Back`}>
            <Link
              to="/app"
              aria-label={t`Back`}
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                className: `app-no-drag text-muted-foreground ${rail ? "md:hidden" : ""}`,
              })}
            >
              <ChevronLeft className="rtl:rotate-180" />
            </Link>
          </IconTooltip>
          <h1 className="font-medium">
            <Trans>Focus</Trans>
          </h1>
        </div>
        <ul aria-label={t`Goals by status`} className="flex flex-wrap items-center gap-3">
          {GOAL_STATUSES.map((status) => (
            <li key={status} data-focus-count={status} className="flex items-center gap-1">
              <GoalStatusChip status={status} copy={copy} inRow={false} />
              <span className="text-body-sm tabular-nums text-muted-foreground">
                {view.counts[status]}
              </span>
            </li>
          ))}
        </ul>
        <NudgeHeaderControls copy={copy} now={view.now} />
        <Toggle
          size="sm"
          className="app-no-drag"
          pressed={hideMoving}
          onPressedChange={(pressed) => setParam("moving", pressed ? "hide" : null)}
        >
          <Trans>Hide moving</Trans>
        </Toggle>
      </header>
      <main className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-4xl">
          <BotFilterChips
            view={view}
            botFilter={botFilter}
            onBotFilter={(botId) => setParam("bot", botId ?? null)}
            className="px-4 pt-3"
          />
          <FocusBoardBody view={view} copy={copy} className="space-y-6 p-4" />
        </div>
      </main>
    </div>
  );
}

/**
 * "All" and one chip per bot with goals, each with its worst status. Picking one filters the
 * board; it scrolls sideways on a phone rather than wrapping.
 */
function BotFilterChips({
  view,
  botFilter,
  onBotFilter,
  className = "",
}: {
  view: FocusBoard;
  botFilter: string | undefined;
  onBotFilter: (botId: string | undefined) => void;
  className?: string;
}) {
  const { t } = useLingui();
  const copy = useGoalCopy();
  if (view.board.isPending || view.board.error || view.botChips.length === 0) return null;
  const chip = (selected: boolean) =>
    `inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-body-sm whitespace-nowrap transition-colors ${
      selected
        ? "border-foreground/20 bg-accent text-foreground"
        : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
    }`;
  return (
    <fieldset
      aria-label={t`Filter by bot`}
      data-focus-bot-chips
      className={`-mb-1 flex min-w-0 gap-2 overflow-x-auto pb-1 [scrollbar-width:none] ${className}`}
    >
      <button
        type="button"
        data-focus-bot-chip="all"
        aria-pressed={!botFilter}
        className={chip(!botFilter)}
        onClick={() => onBotFilter(undefined)}
      >
        <Trans>All</Trans>
      </button>
      {view.botChips.map(({ botId, worst }) => {
        const bot = view.botOf(botId);
        const name = bot?.name ?? t`Bot`;
        return (
          <button
            key={botId}
            type="button"
            data-focus-bot-chip={botId}
            data-focus-bot-chip-status={worst}
            aria-pressed={botFilter === botId}
            aria-label={`${name}, ${copy.status[worst]}`}
            className={chip(botFilter === botId)}
            onClick={() => onBotFilter(botId)}
          >
            {bot ? (
              <BotAvatar avatarSet={bot.avatarSet} color={bot.color} identity={bot.id} size={18} />
            ) : null}
            <span dir="auto" className="max-w-32 truncate">
              {name}
            </span>
            <GoalStatusMark status={worst} copy={copy} />
          </button>
        );
      })}
    </fieldset>
  );
}

/** The grouped rows and the parked fold, or the loading, error or empty state. */
function FocusBoardBody({
  view,
  copy,
  className,
}: {
  view: FocusBoard;
  copy: GoalCopy;
  className: string;
}) {
  const { board, groups, grouped, parked, now, botOf } = view;
  if (board.error)
    return (
      <p role="alert" className="px-4 py-2 text-body text-destructive">
        {errorText(board.error)}
      </p>
    );
  if (board.isPending)
    return (
      <div className="flex justify-center p-8">
        <Spinner />
      </div>
    );
  if (view.empty)
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>
            <Trans>No goals yet</Trans>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  return (
    <div className={className}>
      {groups.map((group) => {
        const bot = botOf(group.botId);
        return (
          <section key={group.botId} data-focus-bot={group.botId}>
            {bot ? (
              <div className="mb-2 flex items-center justify-end gap-2">
                {grouped ? (
                  <h2 className="flex min-w-0 flex-1 items-center text-body-sm font-medium text-muted-foreground">
                    <Link
                      to={`/app/${bot.id}`}
                      className="inline-flex min-w-0 items-center gap-2 rounded-md hover:text-foreground"
                    >
                      <BotAvatar
                        avatarSet={bot.avatarSet}
                        color={bot.color}
                        identity={bot.id}
                        size={20}
                      />
                      <span dir="auto" className="truncate">
                        {bot.name}
                      </span>
                    </Link>
                  </h2>
                ) : null}
                {group.goals.some((goal) => goal.canNudge) ? (
                  <BotNudgeMenu botId={bot.id} copy={copy} />
                ) : null}
              </div>
            ) : null}
            <GoalList group={group} now={now} copy={copy} />
          </section>
        );
      })}
      {parked.length ? (
        <Collapsible data-focus-parked>
          <CollapsibleTrigger className="group flex items-center gap-1 text-body-sm font-medium text-muted-foreground hover:text-foreground">
            <ChevronRight
              className="size-4 transition-transform group-data-panel-open:rotate-90 rtl:rotate-180"
              aria-hidden="true"
            />
            <Trans>Parked</Trans>
            <span className="tabular-nums">{parked.length}</span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul className="mt-2 rounded-xl border border-border">
              {parked.map((goal) => (
                <GoalRowView key={goal.itemId} goal={goal} now={now} copy={copy} />
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

/**
 * The board inside the phone Focus sheet: the bot chips and the same rows and actions as the
 * page, worst first. The sheet owns the bot filter.
 */
export function FocusSheetBoard({
  botId,
  onBotChange,
}: {
  botId: string | undefined;
  onBotChange: (botId: string | undefined) => void;
}) {
  const copy = useGoalCopy();
  const view = useFocusBoard(botId, false);
  return (
    <div className="space-y-3">
      <BotFilterChips view={view} botFilter={botId} onBotFilter={onBotChange} />
      <FocusBoardBody view={view} copy={copy} className="space-y-4" />
    </div>
  );
}

function GoalList({ group, now, copy }: { group: BotGroup; now: Date; copy: GoalCopy }) {
  const leading = group.botRow?.status === "needs_you";
  return (
    <ul className="rounded-xl border border-border">
      {leading && group.botRow ? <BotGoalRowView row={group.botRow} copy={copy} /> : null}
      {group.goals.map((goal) => (
        <GoalRowView key={goal.itemId} goal={goal} now={now} copy={copy} />
      ))}
      {!leading && group.botRow ? <BotGoalRowView row={group.botRow} copy={copy} /> : null}
    </ul>
  );
}

/** The bot's goals, stacked, for the phone goal sheet. */
export function BotGoalList({ botId }: { botId: string }) {
  const copy = useGoalCopy();
  const now = useGoalClock();
  const queries = useSpaceQueries();
  const board = useQuery(queries.goals.list.queryOptions({ input: { botId } }));
  if (board.isPending)
    return (
      <div className="flex justify-center p-6">
        <Spinner />
      </div>
    );
  if (board.error)
    return (
      <p role="alert" className="px-4 py-2 text-body text-destructive">
        {errorText(board.error)}
      </p>
    );
  const goals = board.data.goals
    .filter((goal) => goal.itemStatus === "open")
    .map((goal): Shown => ({ ...goal, shown: goalStatusAt(goal, now) }))
    .sort((a, b) => compareGoals({ ...a, status: a.shown }, { ...b, status: b.shown }));
  return (
    <div className="space-y-2">
      {goals.some((goal) => goal.canNudge) ? (
        <div className="flex justify-end px-4">
          <BotNudgeMenu botId={botId} copy={copy} />
        </div>
      ) : null}
      <GoalList group={{ botId, goals, botRow: board.data.botRows[0] }} now={now} copy={copy} />
    </div>
  );
}
