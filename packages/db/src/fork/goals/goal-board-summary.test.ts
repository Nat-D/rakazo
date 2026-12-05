import { describe, expect, it } from "vitest";
import { goalBoardSummary } from "./goal-read-model.js";

describe("goalBoardSummary", () => {
  it("leaves finished (D20) and parked goals off the badge", () => {
    const row = (status: "stalled" | "finished" | "parked" | "moving") => ({
      botId: "bot-1",
      itemStatus: "open" as const,
      status,
      lapsesAt: null,
    });
    const summary = goalBoardSummary({
      goals: [row("finished"), row("stalled"), row("parked"), row("moving")],
      botRows: [],
    });
    expect(summary).toEqual([
      {
        botId: "bot-1",
        marks: [
          { status: "stalled", lapsesAt: null },
          { status: "moving", lapsesAt: null },
        ],
      },
    ]);
  });
});
