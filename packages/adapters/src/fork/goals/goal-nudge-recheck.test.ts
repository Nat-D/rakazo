import { describe, expect, it } from "vitest";
import { GOAL_NUDGE_MAX_RECHECKS, goalNudgeCheckJob, goalNudgeRecheckAt } from "./goal-nudge.js";

describe("goal nudge re-check after a lost race", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const minutesLater = (retry: number) => {
    const at = goalNudgeRecheckAt(now, retry);
    return at && (at.getTime() - now.getTime()) / 60_000;
  };

  it("backs off from one minute, doubling, then stops for the sweep to take over", () => {
    expect([0, 1, 2, 3].map(minutesLater)).toEqual([1, 2, 4, 8]);
    expect(minutesLater(GOAL_NUDGE_MAX_RECHECKS)).toBeNull();
  });

  it("keeps the bot's one job key, so a re-check replaces its pending check", () => {
    expect(goalNudgeCheckJob("b", now, 2)).toMatchObject({
      payload: { botId: "b", retry: 2 },
      replaceKey: goalNudgeCheckJob("b", now).replaceKey,
    });
  });
});
