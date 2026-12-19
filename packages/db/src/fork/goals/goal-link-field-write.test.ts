import { describe, expect, it } from "vitest";
import type { StoredGoalLinks } from "./goal-links-repository.js";
import { goalLinkFieldWrite } from "./goal-links-repository.js";

// Fork only: the field-wise link save rules (docs/plans/focus-board-v2-chief-triage.md, PR 0).
const clearedAt = new Date("2026-12-19T12:00:00Z");
const now = new Date("2026-12-19T13:00:00Z");
const before = new Date("2026-12-19T11:00:00Z");
const after = new Date("2026-12-19T12:30:00Z");

const cleared: StoredGoalLinks = {
  hubTaskIds: ["T-1"],
  officeTaskId: null,
  officeTaskUrl: null,
  waitingOnNat: null,
  waitingOnNatSince: null,
  nudgePaused: false,
  lastRunId: null,
  version: 2,
  lastClearedReason: "plan PR #31",
  lastClearedAt: clearedAt,
};

describe("goalLinkFieldWrite", () => {
  it("writes only the fields the call set", () => {
    expect(
      goalLinkFieldWrite(cleared, { hubTaskIds: ["T-2"] }, { now, runStartedAt: before }),
    ).toEqual({
      write: { hubTaskIds: ["T-1", "T-2"] },
      staleWaitingOnNat: false,
    });
  });

  it("records the cleared reason and time when a call clears the mark", () => {
    const marked = { ...cleared, waitingOnNat: "merge PR #31", waitingOnNatSince: before };
    expect(
      goalLinkFieldWrite(marked, { waitingOnNat: null }, { now, runStartedAt: after }),
    ).toEqual({
      write: {
        waitingOnNat: null,
        waitingOnNatSince: null,
        lastClearedReason: "merge PR #31",
        lastClearedAt: now,
      },
      staleWaitingOnNat: false,
    });
  });

  it("refuses a re-set of the cleared reason from a run that started before the clear", () => {
    expect(
      goalLinkFieldWrite(cleared, { waitingOnNat: "plan PR #31" }, { now, runStartedAt: before }),
    ).toEqual({ write: {}, staleWaitingOnNat: true });
  });

  it("sets the cleared reason again from a run that started after the clear", () => {
    expect(
      goalLinkFieldWrite(cleared, { waitingOnNat: "plan PR #31" }, { now, runStartedAt: after }),
    ).toEqual({
      write: { waitingOnNat: "plan PR #31", waitingOnNatSince: now },
      staleWaitingOnNat: false,
    });
  });
});
