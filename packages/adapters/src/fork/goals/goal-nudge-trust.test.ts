import { GOAL_NUDGE_TRIGGER } from "@rakazo/contracts/fork";
import { isOwnerStartedRun, PERSON_RUN_TRIGGERS } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { taskPromptIsOutside } from "../../approvals/review-target-sources.js";

// A nudge must never read as its owner's words or consent (D3): these lists stay without it.
describe("a goal nudge run's trust", () => {
  it("is never owner-started, so its prompt is outside content to the approval checks", () => {
    for (const followUpFromUser of [true, false]) {
      const owner = isOwnerStartedRun(GOAL_NUDGE_TRIGGER, followUpFromUser);
      expect(owner).toBe(false);
      expect(taskPromptIsOutside({ trigger: GOAL_NUDGE_TRIGGER }, owner)).toBe(true);
    }
  });

  it("is not a run a person waits on", () => {
    expect(PERSON_RUN_TRIGGERS).not.toContain(GOAL_NUDGE_TRIGGER);
  });
});
