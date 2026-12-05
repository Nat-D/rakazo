import type { ThreadEvents } from "@rakazo/db";

/**
 * Called after fork code changes a goal (a scratchpad item or its links) and the write committed.
 * Publishes the content-free `goals` Space change, so the Focus board and badges read again.
 */
export function goalsChanged(
  events: Pick<ThreadEvents, "publishSpaceChange"> | undefined,
  spaceId: string,
): void {
  void events?.publishSpaceChange?.(spaceId, "goals");
}
