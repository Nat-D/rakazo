import { useNow } from "@rakazo/chat-ui/hooks";
import type { GoalStatus, GoalsSummaryOutput } from "@rakazo/contracts/fork";
import { summarizeGoalMarks } from "@rakazo/core/fork";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { useSpaceQueries } from "../../lib/query/query";

/**
 * The server's Focus board switch as the app last read it: undefined until `goals.summary`
 * answers. The routes read it outside the query provider, so it is kept here as well.
 */
let focusEnabled: boolean | undefined;
const listeners = new Set<() => void>();

function setFocusEnabled(next: boolean) {
  if (focusEnabled === next) return;
  focusEnabled = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The switch for code above the query provider (the routes). */
export function useFocusEnabledSnapshot(): boolean | undefined {
  return useSyncExternalStore(
    subscribe,
    () => focusEnabled,
    () => undefined,
  );
}

const NO_BOTS: GoalsSummaryOutput["bots"] = [];

/** `goals.summary`, read once and again on the `goals`, `runs` and `routines` signals. */
export function useGoalsSummary() {
  const queries = useSpaceQueries();
  const query = useQuery(queries.goals.summary.queryOptions());
  const enabled = query.data?.enabled;
  useEffect(() => {
    if (enabled !== undefined) setFocusEnabled(enabled);
  }, [enabled]);
  return {
    enabled: enabled === true,
    bots: query.data?.bots ?? NO_BOTS,
    known: enabled !== undefined,
  };
}

/** The clock goal statuses are read at; a Waiting goal turns Stalled as its last wake passes. */
export function useGoalClock(): Date {
  return new Date(useNow(60_000));
}

/** One bot's worst status and counts, for its roster badge. */
export function useBotGoalSummary(botId: string | undefined): {
  worst: GoalStatus | null;
  counts: Record<GoalStatus, number>;
} | null {
  const { enabled, bots } = useGoalsSummary();
  const now = useGoalClock();
  if (!enabled || !botId) return null;
  const bot = bots.find((entry) => entry.botId === botId);
  return bot ? summarizeGoalMarks(bot.marks, now) : null;
}
