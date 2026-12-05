/** The Focus board's reads, read again on the `goals`, `runs` and `routines` Space signals. */
export const FORK_GOAL_READS = [
  ["goals", "list"],
  ["goals", "summary"],
  ["goals", "nudgeSettings"],
  ["goals", "nudgeHistory"],
] as const;
