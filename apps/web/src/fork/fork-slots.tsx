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
import { useFocusOpensSheet, usePublishRosterMini } from "./focus/focus-media";
import { FOCUS_PATH, FocusSheetHost, openFocusSheet } from "./focus/focus-sheet";
import { useFocusEnabledSnapshot, useGoalsSummary } from "./focus/focus-state";
import type { RosterTileLayout } from "./focus/goal-badge";
import { GoalBadge } from "./focus/goal-badge";
import { BotGoalsMenuItem } from "./focus/goal-menu-item";

/*
 * The fork's slots in upstream UI (docs/plans/focus-board.md, "UI is slotted"). Each renders
 * nothing while the server's Focus board switch is off, so the app looks exactly like upstream.
 */

const FocusPage = lazyComponent(() =>
  import("./focus/FocusPage").then((module) => module.FocusPage),
);

export { useFocusOpensSheet } from "./focus/focus-media";
export { FOCUS_PATH, openFocusSheet } from "./focus/focus-sheet";

/**
 * Renders a slot only inside the app's router and query client. Upstream renders some of these
 * hosts on their own (as its tests do), and there a slot must be as absent as with the switch off.
 */
function InApp({ children }: { children: ReactNode }) {
  const routed = useInRouterContext();
  const client = useContext(QueryClientContext);
  return routed && client ? children : null;
}

/**
 * The Focus button beside Activity in the sidebar header, at every width and in the mini rail
 * (desktop and phone) too. It opens the board sheet below 768 px or with the mini rail, else the
 * page (`useFocusOpensSheet`), and publishes the roster's `mini` for that rule.
 */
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
  const opensSheet = useFocusOpensSheet();
  usePublishRosterMini(mini);
  const { enabled } = useGoalsSummary();
  if (!enabled) return null;
  return (
    <>
      <FocusSheetHost />
      <IconTooltip label={t`Focus`} side={mini ? "inline-end" : undefined}>
        <Button
          variant={mini ? "ghost" : "floating"}
          size="icon"
          aria-label={t`Focus`}
          data-fork-focus-button
          onClick={() => (opensSheet ? openFocusSheet() : navigate(FOCUS_PATH))}
          className={`app-no-drag ${mini ? "size-12 rounded-xl text-muted-foreground" : ""}`}
        >
          <Target className="size-4" strokeWidth={1.75} aria-hidden="true" />
        </Button>
      </IconTooltip>
    </>
  );
}

/**
 * Formerly the Focus entry in the phone footer menu. The header button now shows on phones too, so
 * this renders nothing; it stays exported only because upstream's footer keeps its one-line hook.
 */
export function ForkPhoneMenuSlot(_props: { onOpen: () => void }) {
  return null;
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

/**
 * Fork items in a chat's right-click or press-and-hold menu: "Goals" for a bot, nothing for a
 * group. Upstream's `BotContextMenu` renders it through its `extraItems` slot.
 */
export function ForkChatMenuSlot({
  kind,
  id,
  onClose,
}: {
  kind: "bot" | "group";
  id: string;
  onClose: () => void;
}) {
  return kind === "bot" ? (
    <InApp>
      <BotGoalsMenuItem botId={id} onClose={onClose} />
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
