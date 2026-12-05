import { useEffect, useState, useSyncExternalStore } from "react";
import { useEventListener } from "../../lib/use-event-listener";

/** From 768 px up the sidebar is beside the chat; below it, the phone layout. */
export function useDesktopWidth(): boolean {
  const [query] = useState(() => window.matchMedia("(min-width: 768px)"));
  const [desktop, setDesktop] = useState(query.matches);
  useEventListener(query, "change", (event) => setDesktop(event.matches));
  return desktop;
}

/*
 * Whether the bots sidebar is the minimized rail. The sidebar header passes its `mini` to the
 * Focus header slot, which publishes it here, so fork code anywhere in the shell can read it.
 */
let rosterMini = false;
const listeners = new Set<() => void>();

function setRosterMini(next: boolean) {
  if (rosterMini === next) return;
  rosterMini = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Called by the sidebar header's Focus slot with the roster's `mini`. */
export function usePublishRosterMini(mini: boolean) {
  useEffect(() => {
    setRosterMini(mini);
    return () => setRosterMini(false);
  }, [mini]);
}

/**
 * Nat's rule (5 Dec 2026): Focus opens in the slide-up sheet below 768 px, or at any width while
 * the bots sidebar is the minimized rail (a Fold's inner screen is 768 px and up). Only the full
 * sidebar from 768 px up opens the `/app/focus` page. The header button, the goal badge and any
 * other Focus entry read this.
 */
export function useFocusOpensSheet(): boolean {
  const desktop = useDesktopWidth();
  const mini = useSyncExternalStore(
    subscribe,
    () => rosterMini,
    () => false,
  );
  return !desktop || mini;
}
