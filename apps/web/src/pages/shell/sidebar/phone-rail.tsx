import { useTimeout } from "@rakazo/chat-ui/hooks";
import { useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";

/**
 * Fork only: on phone widths the collapsed bots sidebar is a 72 px rail of avatars instead of
 * nothing, at least this wide so the chat beside it keeps about 270 px.
 */
export const PHONE_RAIL_MIN_WIDTH = 340;
/** The drawer's width transition, so the roster turns mini once it has shrunk back to the rail. */
export const PHONE_RAIL_TRANSITION_MS = 200;

/**
 * Whether the viewport is wide enough for the phone rail. Read at once, so the first render already
 * has the answer. Electron keeps the drawer: its window controls are laid out for the desktop rail.
 */
export function usePhoneRailAllowed(): boolean {
  const [query] = useState(() =>
    desktopBridge() ? null : window.matchMedia(`(min-width: ${PHONE_RAIL_MIN_WIDTH}px)`),
  );
  const [allowed, setAllowed] = useState(() => query?.matches ?? false);
  useEventListener(query, "change", (event) => setAllowed(event.matches));
  return allowed;
}

/**
 * True while the drawer shrinks back to the rail after closing. Set in the render that closes it,
 * never in an effect, so the roster never shows one frame of mini tiles at the drawer's width.
 */
export function useRailDrawerClosing(drawerOpen: boolean, rail: boolean): boolean {
  const [closing, setClosing] = useState(false);
  const [wasOpen, setWasOpen] = useState(drawerOpen);
  if (wasOpen !== drawerOpen) {
    setWasOpen(drawerOpen);
    // No transition runs under reduced motion, so the rail returns at once.
    setClosing(
      !drawerOpen && rail && !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
  useTimeout(() => setClosing(false), closing ? PHONE_RAIL_TRANSITION_MS : null);
  return closing;
}

/** The phone rail's state: allowed at this width, turned on, and the drawer shrinking back to it. */
export type PhoneRail = { allowed: boolean; on: boolean; closing: boolean };

/** Whether the roster renders as icons: the desktop rail, or the phone rail while no drawer shows. */
export function sidebarMini({
  collapsed,
  isMobile,
  phoneRailAllowed,
  drawerShown,
}: {
  collapsed: boolean;
  isMobile: boolean;
  phoneRailAllowed: boolean;
  /** The drawer is open or still closing. */
  drawerShown: boolean;
}): boolean {
  if (!collapsed) return false;
  return !isMobile || (phoneRailAllowed && !drawerShown);
}

/**
 * The phone sidebar in rail mode: a 72 px column at the leading edge that widens into the drawer.
 * Closed, it sits under right panels (z-20) and the computer overlay (z-30); it stays on top until
 * the close transition ends so it does not slip under the fading scrim.
 */
export function phoneRailAsideClass(open: boolean, closing: boolean): string {
  return `absolute inset-y-0 start-0 ${open || closing ? "z-40" : "z-10"} flex ${open ? "w-[calc(100%-48px)]" : "w-18 touch-pan-y"} max-w-[316px] shrink-0 flex-col overflow-hidden border-e border-sidebar-border bg-sidebar transition-[width,transform] duration-200 ease-out motion-reduce:transition-none`;
}

/**
 * A chat's name under its avatar in every mini rail, phone or desktop. The tile's accessible name
 * already says it.
 */
export function RailLabel({ name, unread }: { name: string; unread: boolean }) {
  return (
    <span
      aria-hidden="true"
      dir="auto"
      data-rail-label=""
      // Clips only sideways, so marks above and below Thai letters stay whole.
      className={`min-h-4 w-full min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap text-center text-caption text-foreground ${
        unread ? "font-semibold" : "font-medium"
      }`}
    >
      {name}
    </span>
  );
}
