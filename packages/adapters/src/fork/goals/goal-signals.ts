/**
 * Called after fork code changes a goal (a scratchpad item or its links) and the write committed.
 * Nothing reads goals yet: the Focus board (docs/plans/focus-board.md, PR 2) adds the `goals`
 * Space change kind and publishes it from here, so every writer already calls the one place.
 */
export function goalsChanged(_spaceId: string): void {}
