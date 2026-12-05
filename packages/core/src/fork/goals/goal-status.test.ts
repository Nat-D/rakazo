import type { GoalHubTask, HubTaskState } from "@rakazo/contracts/fork";
import { describe, expect, it } from "vitest";
import type { GoalRun, GoalStatusInput, HubTaskStatus } from "./goal-status.js";
import {
  botGoalRows,
  compareGoals,
  goalNudgeDue,
  goalStatus,
  goalStatusAt,
  HUB_STATUS_STALE_MS,
  summarizeGoalMarks,
  UNKNOWN_HUB_TASK,
  waitingOnNatAge,
} from "./goal-status.js";

const NOW = new Date("2026-12-05T12:00:00Z");
const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 11, 5, hour, minute));

function goal(overrides: Partial<GoalStatusInput> = {}): GoalStatusInput {
  return {
    item: { title: "Ship the report", notes: "", status: "open", updatedAt: at(8) },
    links: null,
    run: null,
    routines: [],
    hubStatuses: new Map(),
    ...overrides,
  };
}

function run(overrides: Partial<GoalRun> = {}): GoalRun {
  return {
    status: "completed",
    trigger: "user",
    wakeAt: null,
    completedAt: at(9),
    pendingAsk: false,
    awaitingBot: false,
    cloudAgentFollowUp: false,
    ...overrides,
  };
}

function hub(overrides: Partial<HubTaskStatus> = {}): HubTaskStatus {
  return {
    ...UNKNOWN_HUB_TASK,
    state: "in_review",
    ...overrides,
  };
}

const links = (...hubTaskIds: string[]) => ({ hubTaskIds });

describe("goalStatus: Needs you counts only explicit waits", () => {
  it("is Needs you while the goal's run waits for an answer", () => {
    const result = goalStatus(
      goal({ run: run({ status: "waiting_input", completedAt: null }) }),
      NOW,
    );
    expect(result).toMatchObject({ status: "needs_you", reason: { kind: "run_waiting" } });
  });

  it("is Needs you while the goal's run waits for a takeover", () => {
    const result = goalStatus(
      goal({ run: run({ status: "waiting_takeover", completedAt: null }) }),
      NOW,
    );
    expect(result.status).toBe("needs_you");
  });

  it("is Needs you while an ask block the goal's run posted is still pending", () => {
    const result = goalStatus(goal({ run: run({ pendingAsk: true }) }), NOW);
    expect(result).toMatchObject({ status: "needs_you", reason: { kind: "ask_pending" } });
  });

  it("is Needs you when a linked hub task needs a human", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ needsHuman: true })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "needs_you",
      reason: { kind: "hub_needs_you", taskId: "T-2872" },
    });
  });

  it("is not Needs you for needs_input that the owner bot answers first", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ state: "needs_input", waitingOn: "agent" })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "stalled",
      hubTasks: [{ id: "T-2872", flag: "waiting_on_agent" }],
    });
  });

  it("is Stalled, not Needs you, when the hub lists the task as stalled", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([
          [
            "T-2872",
            hub({
              needsHuman: true,
              needsHumanReason: "stalled",
              state: "running",
              runningSessions: 1,
            }),
          ],
        ]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "stalled",
      reason: { kind: "hub_stalled", taskId: "T-2872" },
      hubTasks: [{ flag: "stalled" }],
    });
  });

  it("marks a PR the hub's gate passed as ready to merge, without making it a wait", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ state: "pr_open", mergeDue: true })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "stalled", hubTasks: [{ flag: "merge_due" }] });
  });

  it("is not Needs you once the ask was answered, expired or dismissed (pendingAsk false)", () => {
    expect(goalStatus(goal({ run: run({ pendingAsk: false }) }), NOW).status).toBe("stalled");
  });
});

describe("goalStatus: a plain closing reply is progress (D7)", () => {
  const replied = goal({ run: run({ completedAt: at(9) }) });

  it("is Stalled, not Needs you, when the last run ended with a reply and nothing is scheduled", () => {
    expect(goalStatus(replied, NOW)).toMatchObject({
      status: "stalled",
      reason: { kind: "nothing_scheduled" },
      lastProgressAt: at(9),
      nudgeAt: at(11),
    });
  });

  it("is due for a nudge only once nudgeAt has passed", () => {
    const early = at(10, 30);
    expect(goalNudgeDue(goalStatus(replied, early), early)).toBe(false);
    expect(goalNudgeDue(goalStatus(replied, NOW), NOW)).toBe(true);
  });

  it("uses the stall threshold it is given", () => {
    expect(goalStatus({ ...replied, stallMinutes: 30 }, NOW).nudgeAt).toEqual(at(9, 30));
  });
});

describe("goalStatus: Moving", () => {
  it("is Moving while the goal's run is running", () => {
    const result = goalStatus(goal({ run: run({ status: "running", completedAt: null }) }), NOW);
    expect(result).toMatchObject({ status: "moving", reason: { kind: "run_active" } });
  });

  it("is Moving while the goal's run is queued to start now", () => {
    expect(
      goalStatus(goal({ run: run({ status: "queued", completedAt: null }) }), NOW).status,
    ).toBe("moving");
  });

  it("is Moving while a linked hub task has a running session", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ runningSessions: 1 })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "moving", reason: { kind: "hub_running" } });
  });

  it("is Moving while a review or test task of the hub's gate runs", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ state: "pr_open", gateRunning: 1 })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "moving", reason: { kind: "hub_running" } });
  });
});

describe("goalStatus: Waiting", () => {
  it("is Waiting on an active follow-up routine whose id is in the notes", () => {
    const result = goalStatus(
      goal({
        item: { title: "Report", notes: "follow-up routine r1", status: "open", updatedAt: at(8) },
        routines: [{ id: "r1", nextRunAt: at(14) }],
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "waiting",
      reason: { kind: "follow_up", at: at(14).toISOString() },
      wakesAt: at(14),
      lapsesAt: at(14),
    });
  });

  it("ignores a routine of the bot that the item does not name (D6)", () => {
    expect(goalStatus(goal({ routines: [{ id: "r1", nextRunAt: at(14) }] }), NOW).status).toBe(
      "stalled",
    );
  });

  it("is Stalled when the follow-up's time has already passed", () => {
    const result = goalStatus(
      goal({
        item: { title: "Report", notes: "r1", status: "open", updatedAt: at(8) },
        routines: [{ id: "r1", nextRunAt: at(11) }],
      }),
      NOW,
    );
    expect(result.status).toBe("stalled");
  });

  it("is Waiting on a queued hub task that will start by itself", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([
          ["T-2872", hub({ state: "queued", willStart: true, waitUntil: at(13) })],
        ]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "waiting",
      reason: { kind: "hub_queued", at: at(13).toISOString() },
      wakesAt: at(13),
    });
  });

  it("waits with no time to lapse when the hub does not know when the task starts", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        hubStatuses: new Map([["T-2872", hub({ state: "queued", willStart: true })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "waiting",
      reason: { kind: "hub_queued", at: null },
      wakesAt: null,
      lapsesAt: null,
    });
  });

  it("does not wait on a queued task found only in notes (D6)", () => {
    const result = goalStatus(
      goal({
        item: { title: "Report", notes: "filed T-2872", status: "open", updatedAt: at(8) },
        hubStatuses: new Map([["T-2872", hub({ state: "queued", willStart: true })]]),
      }),
      NOW,
    );
    expect(result.status).toBe("stalled");
  });

  it("is Waiting, with no time to lapse, on another bot's outcome", () => {
    const result = goalStatus(goal({ run: run({ awaitingBot: true }) }), NOW);
    expect(result).toMatchObject({
      status: "waiting",
      reason: { kind: "awaiting_bot" },
      wakesAt: null,
      lapsesAt: null,
    });
  });

  it("is Waiting on a running cloud agent with a follow-up", () => {
    expect(goalStatus(goal({ run: run({ cloudAgentFollowUp: true }) }), NOW).reason).toEqual({
      kind: "cloud_agent",
    });
  });

  it("is Waiting on the goal's run queued for a later retry", () => {
    const result = goalStatus(
      goal({ run: run({ status: "queued", wakeAt: at(12, 30), completedAt: null }) }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "waiting",
      reason: { kind: "retry" },
      wakesAt: at(12, 30),
    });
  });

  it("names the earliest wake and lapses after the last one", () => {
    const result = goalStatus(
      goal({
        item: { title: "Report", notes: "r1 r2", status: "open", updatedAt: at(8) },
        routines: [
          { id: "r2", nextRunAt: at(16) },
          { id: "r1", nextRunAt: at(13) },
        ],
      }),
      NOW,
    );
    expect(result).toMatchObject({ wakesAt: at(13), lapsesAt: at(16) });
  });
});

describe("goalStatus: precedence", () => {
  it("puts Needs you before Moving and Moving before Waiting", () => {
    const hubStatuses = new Map([
      ["T-1001", hub({ runningSessions: 1 })],
      ["T-1002", hub({ needsHuman: true })],
    ]);
    expect(goalStatus(goal({ links: links("T-1001", "T-1002"), hubStatuses }), NOW).status).toBe(
      "needs_you",
    );
    const moving = goalStatus(
      goal({
        item: { title: "Report", notes: "r1", status: "open", updatedAt: at(8) },
        routines: [{ id: "r1", nextRunAt: at(14) }],
        run: run({ status: "running", completedAt: null }),
      }),
      NOW,
    );
    expect(moving.status).toBe("moving");
  });
});

describe("goalStatus: the bot's waiting-on-Nat mark (D21)", () => {
  const marked = (...hubTaskIds: string[]) => ({ hubTaskIds, waitingOnNat: "plan PR #31" });

  it("is Needs you, never due for a nudge, on an open item the bot marked", () => {
    const result = goalStatus(goal({ links: marked() }), NOW);
    expect(result).toMatchObject({ status: "needs_you", reason: { kind: "waiting_on_nat" } });
    expect(goalNudgeDue(result, new Date(NOW.getTime() + 365 * 86_400_000))).toBe(false);
  });

  it("beats Stalled after a plain closing reply", () => {
    expect(goalStatus(goal({ links: marked(), run: run() }), NOW).status).toBe("needs_you");
  });

  it("beats D20 Finished when every linked hub task is done", () => {
    const result = goalStatus(
      goal({
        links: marked("T-1"),
        hubStatuses: new Map([["T-1", hub({ state: "done" })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "needs_you", reason: { kind: "waiting_on_nat" } });
  });

  it("beats a stall the hub lists", () => {
    const result = goalStatus(
      goal({
        links: marked("T-1"),
        hubStatuses: new Map([["T-1", hub({ needsHumanReason: "stalled" })]]),
      }),
      NOW,
    );
    expect(result.status).toBe("needs_you");
  });

  it("beats Moving while the run that set it is still running", () => {
    const result = goalStatus(
      goal({ links: marked(), run: run({ status: "running", completedAt: null }) }),
      NOW,
    );
    expect(result).toMatchObject({ status: "needs_you", reason: { kind: "waiting_on_nat" } });
  });

  it("keeps a parked item Parked: parked means not now", () => {
    const parked = { title: "Later", notes: "", status: "parked" as const, updatedAt: at(1) };
    expect(goalStatus(goal({ item: parked, links: marked() }), NOW).status).toBe("parked");
  });

  it("leaves the hub's own Needs you reason first", () => {
    const result = goalStatus(
      goal({
        links: marked("T-1"),
        hubStatuses: new Map([["T-1", hub({ needsHuman: true })]]),
      }),
      NOW,
    );
    expect(result.reason).toEqual({ kind: "hub_needs_you", taskId: "T-1" });
  });
});

describe("waitingOnNatAge", () => {
  it("asks to check the mark from 3 days on, and never before", () => {
    const since = at(12).toISOString();
    const threeDays = new Date(at(12).getTime() + 3 * 86_400_000);
    expect(waitingOnNatAge(since, new Date(threeDays.getTime() - 60_000))).toMatchObject({
      checkStillTrue: false,
    });
    expect(waitingOnNatAge(since, threeDays)).toEqual({
      minutes: 3 * 24 * 60,
      checkStillTrue: true,
    });
  });
});

describe("goalStatus: parked goals (D8)", () => {
  const parked = { title: "Later", notes: "", status: "parked" as const, updatedAt: at(1) };

  it("is never Stalled and has no nudge time", () => {
    expect(goalStatus(goal({ item: parked }), NOW)).toMatchObject({
      status: "parked",
      nudgeAt: null,
    });
  });

  it("still shows a real wait", () => {
    expect(goalStatus(goal({ item: parked, run: run({ pendingAsk: true }) }), NOW).status).toBe(
      "needs_you",
    );
  });
});

describe("goalStatus: hub ids the hub does not know", () => {
  it("switches the nudge off when every structured id is unknown, and still uses other signals", () => {
    const result = goalStatus(goal({ links: links("T-2872"), run: run() }), NOW);
    expect(result).toMatchObject({
      status: "stalled",
      nudgeOff: "unknown_hub_ids",
      nudgeAt: null,
      hubTasks: [{ id: "T-2872", state: "unknown", fromNotes: false }],
    });
    expect(goalNudgeDue(result, NOW)).toBe(false);
  });

  it("keeps the nudge on when only some structured ids are unknown", () => {
    const result = goalStatus(
      goal({ links: links("T-1001", "T-1002"), hubStatuses: new Map([["T-1001", hub()]]) }),
      NOW,
    );
    expect(result.nudgeOff).toBeNull();
  });

  it("ignores an id from notes that the hub does not know, and keeps the goal nudge-eligible", () => {
    const result = goalStatus(
      goal({ item: { title: "Report", notes: "filed T-2872", status: "open", updatedAt: at(8) } }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "stalled",
      nudgeOff: null,
      hubTasks: [{ id: "T-2872", state: "unknown", fromNotes: true }],
    });
    expect(goalNudgeDue(result, NOW)).toBe(true);
  });

  it("counts an id from notes that the hub knows as running", () => {
    const result = goalStatus(
      goal({
        item: { title: "Report", notes: "filed T-2872", status: "open", updatedAt: at(8) },
        hubStatuses: new Map([["T-2872", hub({ state: "running", runningSessions: 1 })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "moving",
      hubTasks: [{ id: "T-2872", state: "running", fromNotes: true }],
    });
  });
});

describe("goalStatus: last progress", () => {
  it("takes the latest of the item, the goal's run end and counted hub progress", () => {
    const result = goalStatus(
      goal({
        links: links("T-2872"),
        run: run({ completedAt: at(9) }),
        hubStatuses: new Map([["T-2872", hub({ lastProgressAt: at(10) })]]),
      }),
      NOW,
    );
    expect(result.lastProgressAt).toEqual(at(10));
  });

  it("ignores the end of a nudge run, so answering a nudge does not restart the clock", () => {
    const result = goalStatus(
      goal({ run: run({ trigger: "goal_nudge", completedAt: at(11) }) }),
      NOW,
    );
    expect(result.lastProgressAt).toEqual(at(8));
  });

  it("leaves a nudge run's own item write out of the progress that resets nudges", () => {
    const result = goalStatus(
      goal({
        item: { title: "Ship", notes: "will continue", status: "open", updatedAt: at(10, 5) },
        run: run({ trigger: "goal_nudge", createdAt: at(10), completedAt: at(10, 10) }),
      }),
      NOW,
    );
    expect(result).toMatchObject({ lastProgressAt: at(10, 5), progressAt: new Date(0) });
  });

  it("counts an item write after the nudge run ended as progress", () => {
    const result = goalStatus(
      goal({
        item: { title: "Ship", notes: "", status: "open", updatedAt: at(11) },
        run: run({ trigger: "goal_nudge", createdAt: at(10), completedAt: at(10, 10) }),
      }),
      NOW,
    );
    expect(result.progressAt).toEqual(at(11));
  });
});

describe("goalStatus: hub holds on nudges", () => {
  it("holds a goal whose hub task waits on Nat, even before the hub lists it", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([["T-1", hub({ state: "needs_input", waitingOn: "nat" })]]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "stalled", hubHold: "needs_you" });
  });

  it("holds a goal whose structured hub task will start by itself", () => {
    const result = goalStatus(
      goal({ links: links("T-1"), hubStatuses: new Map([["T-1", hub({ willStart: true })]]) }),
      NOW,
    );
    expect(result.hubHold).toBe("will_start");
  });

  it("does not hold a goal on needs_input the owner bot answers first", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([["T-1", hub({ state: "needs_input", waitingOn: "agent" })]]),
      }),
      NOW,
    );
    expect(result.hubHold).toBeNull();
  });
});

describe("goalStatusAt", () => {
  const waiting = { status: "waiting" as const, lapsesAt: at(13).toISOString() };

  it("keeps Waiting until the last wake passes, then turns Stalled", () => {
    expect(goalStatusAt(waiting, NOW)).toBe("waiting");
    expect(goalStatusAt(waiting, at(13, 1))).toBe("stalled");
  });

  it("turns a lapsed parked goal back to Parked, not Stalled", () => {
    expect(goalStatusAt({ ...waiting, itemStatus: "parked" }, at(14))).toBe("parked");
  });

  it("never lapses a wait without a time", () => {
    expect(goalStatusAt({ status: "waiting", lapsesAt: null }, at(23))).toBe("waiting");
  });
});

describe("botGoalRows", () => {
  it("adds a row for a bot whose active run touched no goal, waiting before working", () => {
    const rows = botGoalRows(
      [
        { id: "a", botId: "b1", status: "running" },
        { id: "b", botId: "b1", status: "waiting_input" },
        { id: "c", botId: "b2", status: "running" },
        { id: "d", botId: "b3", status: "waiting_input" },
      ],
      new Set(["d"]),
    );
    expect(rows).toEqual([
      { botId: "b1", status: "needs_you", reason: "waiting_no_goal" },
      { botId: "b2", status: "moving", reason: "working_no_goal" },
    ]);
  });
});

describe("ordering and summary", () => {
  it("sorts worst first, then by oldest progress", () => {
    const rows = [
      { status: "moving" as const, lastProgressAt: at(1).toISOString() },
      { status: "stalled" as const, lastProgressAt: at(9).toISOString() },
      { status: "parked" as const, lastProgressAt: at(1).toISOString() },
      { status: "stalled" as const, lastProgressAt: at(3).toISOString() },
      { status: "waiting" as const, lastProgressAt: at(1).toISOString() },
      { status: "finished" as const, lastProgressAt: at(1).toISOString() },
      { status: "needs_you" as const, lastProgressAt: at(11).toISOString() },
    ];
    expect(
      rows.sort(compareGoals).map((row) => `${row.status}@${row.lastProgressAt.slice(11, 13)}`),
    ).toEqual([
      "needs_you@11",
      "stalled@03",
      "stalled@09",
      "waiting@01",
      "finished@01",
      "moving@01",
      "parked@01",
    ]);
  });

  it("summarizes a bot's marks at now, counting lapsed waits as Stalled", () => {
    const summary = summarizeGoalMarks(
      [
        { status: "waiting", lapsesAt: at(11).toISOString() },
        { status: "moving", lapsesAt: null },
      ],
      NOW,
    );
    expect(summary).toEqual({
      worst: "stalled",
      counts: { needs_you: 0, stalled: 1, waiting: 0, moving: 1 },
    });
  });
});

describe("goalStatus: a hub status the hub has not confirmed lately", () => {
  const confirmed = (msAgo: number) => new Date(NOW.getTime() - msAgo);

  it("counts a running task confirmed within the limit as Moving", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([
          ["T-1", hub({ state: "running", confirmedAt: confirmed(HUB_STATUS_STALE_MS) })],
        ]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "moving", hubTasks: [{ id: "T-1", state: "running" }] });
    expect(result.hubTasks[0]).not.toHaveProperty("stale");
  });

  it("treats a running task confirmed too long ago as unknown, and marks its chip stale", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([
          ["T-1", hub({ state: "running", confirmedAt: confirmed(HUB_STATUS_STALE_MS + 1) })],
        ]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "stalled",
      hubTasks: [{ id: "T-1", state: "running", stale: true }],
    });
  });

  it("does not let a stale willStart keep a goal Waiting", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([
          [
            "T-1",
            hub({
              state: "queued",
              willStart: true,
              confirmedAt: confirmed(HUB_STATUS_STALE_MS + 1),
            }),
          ],
        ]),
      }),
      NOW,
    );
    expect(result.status).toBe("stalled");
  });

  it("never treats a done task as stale", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: new Map([["T-1", hub({ state: "done", confirmedAt: confirmed(86_400_000) })]]),
      }),
      NOW,
    );
    expect(result.hubTasks[0]).toMatchObject({ state: "done" });
    expect(result.hubTasks[0]).not.toHaveProperty("stale");
  });
});

describe("goalStatus: every linked hub task is over (D20)", () => {
  const statuses = (...entries: [string, HubTaskStatus][]) => new Map(entries);

  it("is Finished, never nudged, when every linked task is done", () => {
    const result = goalStatus(
      goal({
        links: links("T-1", "T-2"),
        hubStatuses: statuses(["T-1", hub({ state: "done" })], ["T-2", hub({ state: "done" })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({
      status: "finished",
      reason: { kind: "hub_finished" },
      nudgeAt: null,
      wakesAt: null,
      lapsesAt: null,
    });
    expect(goalNudgeDue(result, new Date(NOW.getTime() + 365 * 86_400_000))).toBe(false);
  });

  it("is Finished with a mix of done and cancelled tasks", () => {
    const result = goalStatus(
      goal({
        links: links("T-1", "T-2"),
        hubStatuses: statuses(
          ["T-1", hub({ state: "done" })],
          ["T-2", hub({ state: "cancelled" })],
        ),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "finished", reason: { kind: "hub_finished" } });
  });

  it.each(["pr_open", "in_review", "testing", "queued", "failed", "unknown"] as const)(
    "stays Stalled while one linked task is %s",
    (state) => {
      const result = goalStatus(
        goal({
          links: links("T-1", "T-2"),
          hubStatuses: statuses(["T-1", hub({ state: "done" })], ["T-2", hub({ state })]),
        }),
        NOW,
      );
      expect(result).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
      expect(result.nudgeAt).not.toBeNull();
    },
  );

  it("stays Stalled on a done task whose PR the hub still calls merge-due", () => {
    const result = goalStatus(
      goal({
        links: links("T-1"),
        hubStatuses: statuses(["T-1", hub({ state: "done", mergeDue: true })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
  });

  it("stays Stalled with an old done row and another task the hub does not know", () => {
    const old = new Date(NOW.getTime() - 86_400_000);
    const result = goalStatus(
      goal({
        links: links("T-1", "T-2"),
        hubStatuses: statuses(["T-1", hub({ state: "done", confirmedAt: old })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
  });

  it("counts a stale cache row as unknown, so it blocks Finished", () => {
    const old = new Date(NOW.getTime() - HUB_STATUS_STALE_MS - 1);
    const result = goalStatus(
      goal({
        links: links("T-1", "T-2"),
        hubStatuses: statuses(
          ["T-1", hub({ state: "done" })],
          ["T-2", hub({ state: "in_review", confirmedAt: old })],
        ),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
  });

  it("is Finished on ids from notes the hub knows, all done", () => {
    const result = goalStatus(
      goal({
        item: { title: "Ship T-101", notes: "Filed T-102", status: "open", updatedAt: at(8) },
        hubStatuses: statuses(["T-101", hub({ state: "done" })], ["T-102", hub({ state: "done" })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "finished", reason: { kind: "hub_finished" } });
    expect(result.hubTasks.every((task) => task.fromNotes)).toBe(true);
  });

  it("ignores an id from notes the hub does not know, but needs one counted task", () => {
    const known = goalStatus(
      goal({
        item: { title: "Ship", notes: "Filed T-101, see T-109", status: "open", updatedAt: at(8) },
        hubStatuses: statuses(["T-101", hub({ state: "done" })]),
      }),
      NOW,
    );
    expect(known).toMatchObject({ status: "finished", reason: { kind: "hub_finished" } });

    const none = goalStatus(
      goal({
        item: { title: "Ship", notes: "See T-109", status: "open", updatedAt: at(8) },
      }),
      NOW,
    );
    expect(none).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
  });

  it("stays Stalled as today without hub links", () => {
    const result = goalStatus(goal(), NOW);
    expect(result).toMatchObject({ status: "stalled", reason: { kind: "nothing_scheduled" } });
  });

  it("keeps a parked item Parked", () => {
    const result = goalStatus(
      goal({
        item: { title: "Ship", notes: "", status: "parked", updatedAt: at(8) },
        links: links("T-1"),
        hubStatuses: statuses(["T-1", hub({ state: "done" })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "parked", reason: { kind: "parked" }, nudgeAt: null });
  });

  it("is Waiting on a routine follow-up even when every task is done", () => {
    const result = goalStatus(
      goal({
        item: { title: "Ship", notes: "follow-up r-1", status: "open", updatedAt: at(8) },
        links: links("T-1"),
        routines: [{ id: "r-1", nextRunAt: at(14) }],
        hubStatuses: statuses(["T-1", hub({ state: "done" })]),
      }),
      NOW,
    );
    expect(result).toMatchObject({ status: "waiting", reason: { kind: "follow_up" } });
  });

  it("is Moving or Needs you before Finished", () => {
    const base = {
      links: links("T-1"),
      hubStatuses: statuses(["T-1", hub({ state: "done" })]),
    };
    expect(goalStatus(goal({ ...base, run: run({ status: "running" }) }), NOW).status).toBe(
      "moving",
    );
    expect(goalStatus(goal({ ...base, run: run({ pendingAsk: true }) }), NOW).status).toBe(
      "needs_you",
    );
  });

  it("turns a lapsed wait Finished, not Stalled, when every counted hub task is over", () => {
    const lapsed = {
      status: "waiting" as const,
      lapsesAt: at(11).toISOString(),
      itemStatus: "open" as const,
    };
    const chip = (state: HubTaskState, extra: Partial<GoalHubTask> = {}) => ({
      id: "T-101",
      state,
      fromNotes: false,
      ...extra,
    });
    expect(goalStatusAt({ ...lapsed, hubTasks: [chip("done"), chip("cancelled")] }, NOW)).toBe(
      "finished",
    );
    expect(goalStatusAt({ ...lapsed, hubTasks: [chip("done"), chip("pr_open")] }, NOW)).toBe(
      "stalled",
    );
    expect(goalStatusAt({ ...lapsed, hubTasks: [chip("done", { flag: "merge_due" })] }, NOW)).toBe(
      "stalled",
    );
    expect(goalStatusAt({ ...lapsed, hubTasks: [chip("running", { stale: true })] }, NOW)).toBe(
      "stalled",
    );
    // An id from notes the hub does not know is ignored.
    const fromNotes = [chip("done"), chip("unknown")].map((c) => ({ ...c, fromNotes: true }));
    expect(goalStatusAt({ ...lapsed, hubTasks: fromNotes }, NOW)).toBe("finished");
    expect(goalStatusAt({ ...lapsed, hubTasks: [] }, NOW)).toBe("stalled");
    expect(goalStatusAt({ ...lapsed, itemStatus: "parked", hubTasks: [chip("done")] }, NOW)).toBe(
      "parked",
    );
  });
});
