/*
 * Fork only: the server's Focus board switch as the app last read it, undefined until
 * `goals.summary` answers. Kept in a module of its own, with no dependencies, so the routes and the
 * startup route parsing can read it without loading the query client.
 */

let focusEnabled: boolean | undefined;
const listeners = new Set<() => void>();

export function getFocusEnabled() {
  return focusEnabled;
}

export function setFocusEnabled(next: boolean) {
  if (focusEnabled === next) return;
  focusEnabled = next;
  for (const listener of listeners) listener();
}

export function subscribeFocusEnabled(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
