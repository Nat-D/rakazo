import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { QueryClientContext } from "@tanstack/react-query";
import { Target } from "lucide-react";
import type { ReactNode } from "react";
import { useContext } from "react";
import { Route, useInRouterContext, useNavigate } from "react-router-dom";
import { CallLayout } from "../components/call/CallLayout";
import { IconTooltip } from "../components/IconTooltip";
import { PageLoading } from "../components/PageLoading";
import { lazyComponent } from "../lib/platform/preload-recovery";
import { useFocusEnabledSnapshot, useGoalsSummary } from "./focus/focus-state";
import type { RosterTileLayout } from "./focus/goal-badge";
import { GoalBadge } from "./focus/goal-badge";

/*
 * The fork's slots in upstream UI (docs/plans/focus-board.md, "UI is slotted"). Each renders
 * nothing while the server's Focus board switch is off, so the app looks exactly like upstream.
 */

const FocusPage = lazyComponent(() =>
  import("./focus/FocusPage").then((module) => module.FocusPage),
);

export const FOCUS_PATH = "/app/focus";

/**
 * Renders a slot only inside the app's router and query client. Upstream renders some of these
 * hosts on their own (as its tests do), and there a slot must be as absent as with the switch off.
 */
function InApp({ children }: { children: ReactNode }) {
  const routed = useInRouterContext();
  const client = useContext(QueryClientContext);
  return routed && client ? children : null;
}

/** The Focus button beside Activity in the sidebar header, in the desktop mini rail too. */
export function ForkSidebarHeaderSlot({ mini = false }: { mini?: boolean }) {
  return (
    <InApp>
      <FocusHeaderButton mini={mini} />
    </InApp>
  );
}

function FocusHeaderButton({ mini }: { mini: boolean }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { enabled } = useGoalsSummary();
  if (!enabled) return null;
  return (
    <IconTooltip label={t`Focus`} side={mini ? "inline-end" : undefined}>
      <Button
        variant={mini ? "ghost" : "floating"}
        size="icon"
        aria-label={t`Focus`}
        data-fork-focus-button
        onClick={() => navigate(FOCUS_PATH)}
        // The phone opens the board from the footer menu instead.
        className={`app-no-drag hidden md:inline-flex ${mini ? "size-12 rounded-xl text-muted-foreground" : ""}`}
      >
        <Target className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
    </IconTooltip>
  );
}

/** The Focus entry in the phone footer menu, next to Board. */
export function ForkPhoneMenuSlot({ onOpen }: { onOpen: () => void }) {
  return (
    <InApp>
      <FocusMenuItem onOpen={onOpen} />
    </InApp>
  );
}

function FocusMenuItem({ onOpen }: { onOpen: () => void }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { enabled } = useGoalsSummary();
  if (!enabled) return null;
  return (
    <Button
      variant="ghost"
      size="lg"
      className="w-full justify-start gap-2.5 font-normal md:hidden"
      data-fork-focus-menu-item
      onClick={() => {
        onOpen();
        navigate(FOCUS_PATH);
      }}
    >
      <Target className="text-muted-foreground" strokeWidth={1.75} />
      {t`Focus`}
    </Button>
  );
}

/** The goal badge on a bot's roster tile, beside (not inside) the tile's own button. */
export function ForkRosterTileBadge({
  botId,
  layout,
}: {
  botId: string | undefined;
  layout: RosterTileLayout;
}) {
  return botId ? (
    <InApp>
      <GoalBadge botId={botId} layout={layout} />
    </InApp>
  ) : null;
}

/** Waits for the switch before a deep link to the board decides what to show. */
function FocusRoute() {
  const { enabled, known } = useGoalsSummary();
  return known && enabled ? <FocusPage /> : <PageLoading />;
}

/**
 * The `/app/focus` route inside the app rail layout. Absent once the server says the board is
 * off, so the path falls through to upstream's routes as if the fork were not there.
 */
export function useForkAppRailRoutes() {
  const enabled = useFocusEnabledSnapshot();
  if (enabled === false) return null;
  return (
    <Route element={<CallLayout />}>
      <Route path={FOCUS_PATH} element={<FocusRoute />} />
    </Route>
  );
}
