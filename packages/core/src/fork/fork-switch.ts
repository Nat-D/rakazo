/** The fork's Focus board switch. Unset (or anything but `on`) keeps upstream behaviour. */
export const FORK_FOCUS_BOARD_ENV = "FORK_FOCUS_BOARD";

export function forkFocusBoardEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[FORK_FOCUS_BOARD_ENV]?.trim().toLowerCase() === "on";
}
