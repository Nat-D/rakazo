import type { GoalNudgeSettings, GoalRow } from "@rakazo/contracts/fork";
import { GOAL_NUDGE_MAX_IN_ROW, NUDGE_PAUSED_FOREVER } from "@rakazo/contracts/fork";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Spinner,
  Switch,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { BellOff, BellRing, Hand, History, MoreHorizontal, Pause } from "lucide-react";
import { useId } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { GoalCopy } from "./goal-copy";

const THRESHOLDS = [30, 60, 120, 240, 480, 1440] as const;

/** The account's nudge settings, read once and again on the `goals` signal. */
export function useNudgeSettings(): GoalNudgeSettings | undefined {
  const queries = useSpaceQueries();
  return useQuery(queries.goals.nudgeSettings.queryOptions()).data;
}

function useSaveNudgeSettings() {
  const queries = useSpaceQueries();
  return useSave({
    stale: [queries.goals.nudgeSettings.key(), queries.goals.list.key()],
    save: (
      input: { autoNudge?: boolean; pausedUntil?: string | null; stallMinutes?: number },
      rpc,
    ) => rpc.goals.setNudgeSettings(input),
    onFailed: (error) => toast.error(errorText(error)),
  });
}

function tomorrowMorning(now: Date): string {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(8, 0, 0, 0);
  return next.toISOString();
}

/**
 * The board header's nudge controls: the account's auto-nudge switch, and once it is on, its pause
 * menu and the stall threshold. The daily cap shows only when reached.
 */
export function NudgeHeaderControls({ copy, now }: { copy: GoalCopy; now: Date }) {
  const settings = useNudgeSettings();
  const save = useSaveNudgeSettings();
  const switchId = useId();
  const thresholdId = useId();
  if (!settings) return null;
  const autoNudge =
    save.pending && save.input?.autoNudge !== undefined ? save.input.autoNudge : settings.autoNudge;
  const pausedUntil =
    settings.pausedUntil && Date.parse(settings.pausedUntil) > now.getTime()
      ? settings.pausedUntil
      : null;
  const capUntil =
    settings.capUntil && Date.parse(settings.capUntil) > now.getTime() ? settings.capUntil : null;
  return (
    <div data-focus-nudge-controls className="app-no-drag flex flex-wrap items-center gap-2">
      <label
        htmlFor={switchId}
        className="flex items-center gap-2 text-body-sm text-muted-foreground"
      >
        <Switch
          id={switchId}
          data-focus-auto-nudge
          checked={autoNudge}
          disabled={save.pending}
          onCheckedChange={(checked) => save.run({ autoNudge: checked })}
        />
        {copy.nudge.autoNudge}
      </label>
      {autoNudge ? (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={copy.nudge.pauseMenu}
                  className="text-muted-foreground"
                  data-focus-pause-menu
                />
              }
            >
              <Pause aria-hidden="true" />
              {pausedUntil
                ? pausedUntil === NUDGE_PAUSED_FOREVER
                  ? copy.nudge.pausedForever
                  : copy.nudge.pausedUntil(pausedUntil)
                : null}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto">
              {pausedUntil ? (
                <DropdownMenuItem onClick={() => save.run({ pausedUntil: null })}>
                  {copy.nudge.resume}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                onClick={() =>
                  save.run({ pausedUntil: new Date(now.getTime() + 3_600_000).toISOString() })
                }
              >
                {copy.nudge.pauseHour}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => save.run({ pausedUntil: tomorrowMorning(now) })}>
                {copy.nudge.pauseMorning}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => save.run({ pausedUntil: NUDGE_PAUSED_FOREVER })}>
                {copy.nudge.pauseForever}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <label
            htmlFor={thresholdId}
            className="flex items-center gap-2 text-body-sm text-muted-foreground"
          >
            {copy.nudge.threshold}
            <OptionSelect
              id={thresholdId}
              size="sm"
              className="w-28"
              value={String(settings.stallMinutes)}
              options={THRESHOLDS.map((minutes) => ({
                value: String(minutes),
                label: copy.nudge.minutes(minutes),
              }))}
              onValueChange={(value) => save.run({ stallMinutes: Number(value) })}
            />
          </label>
          {capUntil ? (
            <span role="status" className="text-label text-warning">
              {copy.nudge.capReached(capUntil)}
            </span>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The bot group header's menu: pause or resume this bot's automatic nudges. */
export function BotNudgeMenu({ botId, copy }: { botId: string; copy: GoalCopy }) {
  const settings = useNudgeSettings();
  const queries = useSpaceQueries();
  const save = useSave({
    stale: [queries.goals.nudgeSettings.key(), queries.goals.list.key()],
    save: (input: { botId: string; autoNudge: boolean }, rpc) => rpc.goals.setBotAutoNudge(input),
    onFailed: (error) => toast.error(errorText(error)),
  });
  if (!settings) return null;
  const paused = settings.pausedBotIds.includes(botId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={copy.nudge.botMenu}
            className="text-muted-foreground"
            data-focus-bot-menu={botId}
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto">
        <DropdownMenuItem
          disabled={save.pending}
          onClick={() => save.run({ botId, autoNudge: paused })}
        >
          {paused ? <BellRing /> : <BellOff />}
          {paused ? copy.nudge.resumeBot : copy.nudge.pauseBot}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the row says about nudges: the last one and the count, a give-up, or what pauses it. */
export function goalNudgeLine(
  goal: GoalRow,
  settings: GoalNudgeSettings | undefined,
  copy: GoalCopy,
  now: Date,
): string | null {
  const { nudge } = goal;
  if (nudge.hold === "gave_up") return copy.nudge.gaveUp;
  if (nudge.hold === "hub_holds" && goal.itemStatus === "open") return copy.nudge.hubHolds;
  if (
    !goal.nudgePaused &&
    settings?.pausedBotIds.includes(goal.botId) &&
    goal.itemStatus === "open"
  )
    return copy.nudge.botPaused;
  if (!nudge.last) return null;
  return copy.nudge.last(
    nudge.last.kind,
    formatRelativeTime(nudge.last.at, now),
    nudge.autoInRow,
    GOAL_NUDGE_MAX_IN_ROW,
  );
}

/** The row's Nudge button: sends one nudge now, past every pause, unless the bot is busy. */
export function NudgeButton({ goal, copy }: { goal: GoalRow; copy: GoalCopy }) {
  const queries = useSpaceQueries();
  const nudge = useSave({
    stale: [queries.goals.list.key(), queries.goals.summary.key()],
    save: (input: { itemId: string }, rpc) => rpc.goals.nudge(input),
    onSaved: () => toast.success(copy.nudge.sent),
    onFailed: (error) => toast.error(errorText(error)),
  });
  if (goal.itemStatus !== "open") return null;
  const blocked = goal.nudge.manual;
  const label = blocked ? copy.nudge.blocked[blocked] : copy.nudge.button;
  return (
    <IconTooltip label={label}>
      {/* A disabled button gets no pointer events, so the wrapper keeps the reason reachable. */}
      <span className="inline-flex">
        <Button
          variant="ghost"
          size="icon"
          className="text-muted-foreground"
          aria-label={copy.nudge.button}
          data-goal-nudge={goal.itemId}
          disabled={!!blocked || nudge.pending}
          onClick={() => nudge.run({ itemId: goal.itemId })}
        >
          <Hand aria-hidden="true" />
        </Button>
      </span>
    </IconTooltip>
  );
}

/** The goal's nudge history, read when opened; its title comes from the item, shown as data. */
export function NudgeHistory({ goal, copy, now }: { goal: GoalRow; copy: GoalCopy; now: Date }) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="text-muted-foreground"
            aria-label={copy.nudge.history}
            title={copy.nudge.history}
            data-goal-nudge-history={goal.itemId}
          />
        }
      >
        <History aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 max-w-[calc(100vw-2rem)] p-3">
        <PopoverTitle dir="auto" className="truncate text-body-sm font-medium">
          {goal.title}
        </PopoverTitle>
        <NudgeHistoryList itemId={goal.itemId} copy={copy} now={now} />
      </PopoverContent>
    </Popover>
  );
}

function NudgeHistoryList({ itemId, copy, now }: { itemId: string; copy: GoalCopy; now: Date }) {
  const queries = useSpaceQueries();
  const history = useQuery(queries.goals.nudgeHistory.queryOptions({ input: { itemId } }));
  if (history.isPending)
    return (
      <div className="flex justify-center p-2">
        <Spinner />
      </div>
    );
  if (history.error)
    return (
      <p role="alert" className="text-label text-destructive">
        {errorText(history.error)}
      </p>
    );
  if (!history.data.length)
    return <p className="mt-2 text-label text-muted-foreground">{copy.nudge.noHistory}</p>;
  return (
    <ul className="mt-2 space-y-1">
      {history.data.map((record) => (
        <li key={record.id} className="flex justify-between gap-3 text-label">
          <span>{copy.nudge.record[record.kind][record.outcome]}</span>
          <span className="text-muted-foreground">{formatRelativeTime(record.at, now)}</span>
        </li>
      ))}
    </ul>
  );
}
