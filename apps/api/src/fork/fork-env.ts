import { forkFocusBoardEnabled } from "@rakazo/core/fork";

/**
 * The fork's settings, kept out of the upstream env schema. `FORK_FOCUS_BOARD=on` turns on the
 * Focus board (docs/plans/focus-board.md); unset means upstream behaviour. Not a secret.
 */
export function readForkEnv(source: Readonly<Record<string, string | undefined>> = process.env) {
  return { focusBoard: forkFocusBoardEnabled(source) };
}
