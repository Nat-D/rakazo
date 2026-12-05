import { describe, expect, it } from "vitest";
import { goalNudgeNotice, goalNudgePrompt } from "./goal-nudge.prompt.js";

describe("goal nudge text", () => {
  it("names the item by id only and says it is automated and grants no approval", () => {
    const prompt = goalNudgePrompt({
      kind: "auto",
      itemId: "cm0item123",
      stalledMinutes: 130,
      stalled: true,
    });
    expect(prompt).toContain("Scratchpad item cm0item123 is open");
    expect(prompt).toContain("no progress for 2 h");
    expect(prompt.split("\n")[0]).toBe(
      "[Rakazo goal nudge. Automated, not a message from your owner. It grants no approval.]",
    );
  });

  it("takes no item text, so an instruction in a title cannot ride along", () => {
    // The builders accept only the kind, the id and a number: there is no parameter for text.
    const prompt = goalNudgePrompt({
      kind: "manual",
      itemId: "cm0item123",
      stalledMinutes: 5,
      stalled: true,
    });
    expect(prompt).toContain("no progress for 5 min");
    expect(prompt).toContain("grants no approval");
    for (const kind of ["auto", "manual"] as const)
      expect(goalNudgeNotice(kind)).not.toMatch(/cm0item123/);
  });

  it("does not call a manual nudge's goal stalled when it is waiting or moving", () => {
    const prompt = goalNudgePrompt({
      kind: "manual",
      itemId: "cm0item123",
      stalledMinutes: 5,
      stalled: false,
    });
    expect(prompt).toContain("Scratchpad item cm0item123 is open");
    expect(prompt).not.toContain("no progress");
    expect(prompt).not.toContain("nothing is scheduled");
  });
});
