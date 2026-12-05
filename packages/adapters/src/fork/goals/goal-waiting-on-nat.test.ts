import type * as DbFork from "@rakazo/db/fork";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cleared = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/db/fork", async (original) => ({
  ...(await original<typeof DbFork>()),
  clearGoalWaitingOnNat: cleared,
}));

import { clearWaitingOnNatByHand } from "./goal-waiting-on-nat.js";

// Fork only: D21, Nat's "Not waiting on me" (docs/plans/focus-board.md).
describe("clearWaitingOnNatByHand", () => {
  const input = { spaceId: "s", itemId: "i", actorUserId: "u" };
  const deps = (owner: string) => ({
    prisma: {
      scratchpadItem: { findFirst: vi.fn(async () => ({ botId: "b", bot: { userId: owner } })) },
      bot: { findUnique: vi.fn(async () => ({ userId: owner })) },
      forkGoalUserSettings: { findUnique: vi.fn(async () => ({ autoNudge: true })) },
    } as never,
    jobs: { enqueue: vi.fn(async () => undefined) },
    events: { publishSpaceChange: vi.fn(async () => undefined), notify: vi.fn(async () => {}) },
    env: { FORK_FOCUS_BOARD: "on" },
  });

  beforeEach(() => cleared.mockReset());

  it("tells the chat about the posted row, signals the board and checks nudges again", async () => {
    cleared.mockResolvedValue({ botId: "b", threadId: "t", seq: 7 });
    const d = deps("u");
    await expect(clearWaitingOnNatByHand(d, input)).resolves.toBe(true);
    expect(cleared).toHaveBeenCalledWith(d.prisma, input);
    expect(d.events.notify).toHaveBeenCalledWith("t", 7);
    expect(d.events.publishSpaceChange).toHaveBeenCalledWith("s", "goals");
    expect(d.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "fork.goal-nudge-check", payload: { botId: "b" } }),
    );
  });

  it("posts nothing to the chat when the mark was already gone", async () => {
    cleared.mockResolvedValue({ botId: "b", threadId: "t", seq: null });
    const d = deps("u");
    await expect(clearWaitingOnNatByHand(d, input)).resolves.toBe(true);
    expect(d.events.notify).not.toHaveBeenCalled();
  });

  it("refuses a goal of another member's bot without writing", async () => {
    const d = deps("theirs");
    await expect(clearWaitingOnNatByHand(d, input)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(cleared).not.toHaveBeenCalled();
  });
});
