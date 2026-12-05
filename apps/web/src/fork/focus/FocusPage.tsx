import { Trans, useLingui } from "@lingui/react/macro";
import type { BotGoalRow, GoalRow, GoalRowStatus } from "@rakazo/contracts/fork";
import { GOAL_STATUSES } from "@rakazo/contracts/fork";
import { compareGoals, goalStatusAt } from "@rakazo/core/fork";
import {
  BotAvatar,
  Button,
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
import { BotGoalRowView, GoalRowView, GoalStatusChip } from "./goal-rows";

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

/** The Focus board: every bot goal in the Space, worst first, so a stalled one stands out. */
export function FocusPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const copy = useGoalCopy();
  const now = useGoalClock();
  const [params, setParams] = useSearchParams();
  const botFilter = params.get("bot") ?? undefined;
  const hideMoving = params.get("moving") === "hide";
  const queries = useSpaceQueries();
  const board = useQuery(queries.goals.list.queryOptions({ input: {} }));
  const bots = useQuery(queries.bots.list.queryOptions()).data ?? [];
  const botOf = (id: string) => bots.find((bot) => bot.id === id);

  const all = (board.data?.goals ?? [])
    .filter((goal) => !botFilter || goal.botId === botFilter)
    .map((goal): Shown => ({ ...goal, shown: goalStatusAt(goal, now) }))
    .sort((a, b) => compareGoals({ ...a, status: a.shown }, { ...b, status: b.shown }));
  const botRows = (board.data?.botRows ?? []).filter(
    (row) => !botFilter || row.botId === botFilter,
  );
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
  const groups = groupByBot(shownOpen, shownBotRows);
  const grouped = new Set([...open, ...botRows].map((row) => row.botId)).size > 1;
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const filteredBot = botFilter ? botOf(botFilter) : undefined;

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
                {counts[status]}
              </span>
            </li>
          ))}
        </ul>
        <NudgeHeaderControls copy={copy} now={now} />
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
        {filteredBot ? (
          <div className="flex items-center gap-2 px-4 pt-3">
            <span className="text-body-sm text-muted-foreground">{filteredBot.name}</span>
            <Button variant="text" size="sm" onClick={() => setParam("bot", null)}>
              <Trans>Show all bots</Trans>
            </Button>
          </div>
        ) : null}
        {board.error ? (
          <p role="alert" className="px-4 py-2 text-body text-destructive">
            {errorText(board.error)}
          </p>
        ) : board.isPending ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : all.length === 0 && botRows.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <Trans>No goals yet</Trans>
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="mx-auto w-full max-w-4xl space-y-6 p-4">
            {groups.map((group) => {
              const bot = botOf(group.botId);
              return (
                <section key={group.botId} data-focus-bot={group.botId}>
                  {bot ? (
                    <div className="mb-2 flex items-center justify-end gap-2">
                      {grouped ? (
                        <h2 className="flex min-w-0 flex-1 items-center gap-2 text-body-sm font-medium text-muted-foreground">
                          <BotAvatar
                            avatarSet={bot.avatarSet}
                            color={bot.color}
                            identity={bot.id}
                            size={20}
                          />
                          <span dir="auto" className="truncate">
                            {bot.name}
                          </span>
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
        )}
      </main>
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
