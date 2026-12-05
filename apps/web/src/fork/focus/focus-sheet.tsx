import { Trans, useLingui } from "@lingui/react/macro";
import { Sheet, SheetContent, SheetTitle, Spinner } from "@rakazo/ui-web";
import type { PointerEvent } from "react";
import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { useDesktopWidth } from "./focus-media";

/*
 * The phone Focus sheet (docs/plans/focus-board.md, "Phone entry point"). Below 768 px the Focus
 * button opens the board in a bottom sheet instead of the page. Anything may open it through
 * `openFocusSheet`, with a bot picked or not; from 768 px up that opens the page instead.
 */

const FocusSheetBoard = lazyComponent(() =>
  import("./FocusPage").then((module) => module.FocusSheetBoard),
);

export const FOCUS_PATH = "/app/focus";

/** The board page, filtered to a bot when one is given. */
export function focusBoardPath(botId?: string): string {
  return botId ? `${FOCUS_PATH}?bot=${encodeURIComponent(botId)}` : FOCUS_PATH;
}

type SheetState = { open: false } | { open: true; botId: string | undefined };

const CLOSED: SheetState = { open: false };
let sheet: SheetState = CLOSED;
/** Every mounted host, first one renders. The header can be on screen twice (drawer and rail). */
const hosts: object[] = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Opens the Focus board: the sheet below 768 px, the page from 768 px up. `botId` picks that
 * bot's chip. Returns false, and does nothing, while no host is mounted (the switch is off, or
 * the shell is not on screen).
 */
export function openFocusSheet(botId?: string): boolean {
  if (hosts.length === 0) return false;
  sheet = { open: true, botId };
  notify();
  return true;
}

export function closeFocusSheet() {
  if (!sheet.open) return;
  sheet = CLOSED;
  notify();
}

/** Picks a bot chip in the open sheet, or All with no id. */
export function setFocusSheetBot(botId: string | undefined) {
  if (!sheet.open) return;
  sheet = { open: true, botId };
  notify();
}

function useFocusSheet(): SheetState {
  return useSyncExternalStore(
    subscribe,
    () => sheet,
    () => CLOSED,
  );
}

function useIsFirstHost(): boolean {
  const [me] = useState(() => ({}));
  useEffect(() => {
    hosts.push(me);
    notify();
    return () => {
      hosts.splice(hosts.indexOf(me), 1);
      if (hosts.length === 0) sheet = CLOSED;
      notify();
    };
  }, [me]);
  return useSyncExternalStore(
    subscribe,
    () => hosts[0] === me,
    () => false,
  );
}

/** Mounted with every Focus button; only the first one mounted renders the sheet. */
export function FocusSheetHost() {
  const first = useIsFirstHost();
  return first ? <FocusSheetOwner /> : null;
}

/** Pulling the handle down this far closes the sheet. */
const SWIPE_CLOSE_PX = 80;

function FocusSheetOwner() {
  const { t } = useLingui();
  const state = useFocusSheet();
  const desktop = useDesktopWidth();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  // From 768 px up, an open request opens the page.
  const botId = state.open ? state.botId : undefined;
  useEffect(() => {
    if (!state.open || !desktop) return;
    closeFocusSheet();
    navigate(focusBoardPath(botId));
  }, [state.open, botId, desktop, navigate]);

  // Anything in the sheet that navigates (Open chat, a bot's name, Open full board) closes it.
  const shownPath = useRef(pathname);
  useEffect(() => {
    if (shownPath.current === pathname) return;
    shownPath.current = pathname;
    closeFocusSheet();
  }, [pathname]);

  const drag = useRef<{ startY: number } | null>(null);
  const [dragY, setDragY] = useState(0);
  const endDrag = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const moved = drag.current ? event.clientY - drag.current.startY : 0;
    drag.current = null;
    setDragY(0);
    if (!cancelled && moved >= SWIPE_CLOSE_PX) closeFocusSheet();
  };

  if (!state.open || desktop) return null;
  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : closeFocusSheet())}>
      <SheetContent
        side="bottom"
        data-focus-sheet
        className="max-h-[80vh] gap-0 overflow-auto rounded-t-2xl pb-4"
        style={dragY ? { transform: `translateY(${dragY}px)`, transition: "none" } : undefined}
      >
        <div
          data-focus-sheet-handle
          aria-hidden="true"
          className="flex h-6 shrink-0 cursor-grab touch-none justify-center pt-2"
          onPointerDown={(event) => {
            drag.current = { startY: event.clientY };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (drag.current) setDragY(Math.max(0, event.clientY - drag.current.startY));
          }}
          onPointerUp={(event) => endDrag(event, false)}
          onPointerCancel={(event) => endDrag(event, true)}
        >
          <span className="h-1 w-10 rounded-full bg-muted-foreground/40" />
        </div>
        <div className="flex items-center justify-between gap-2 px-4 pe-12 pb-3">
          <SheetTitle>{t`Focus`}</SheetTitle>
          <Link
            to={focusBoardPath(botId)}
            data-focus-open-board
            onClick={closeFocusSheet}
            className="text-body-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <Trans>Open full board</Trans>
          </Link>
        </div>
        <div className="px-4">
          <Suspense
            fallback={
              <div className="flex justify-center p-6">
                <Spinner />
              </div>
            }
          >
            <FocusSheetBoard botId={botId} onBotChange={setFocusSheetBot} />
          </Suspense>
        </div>
      </SheetContent>
    </Sheet>
  );
}
