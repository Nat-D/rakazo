import { describe, expect, it } from "vitest";
import type {
  AutoNudgeInput,
  GoalNudgeRecordInput,
  NudgeBotInput,
  NudgeGoalInput,
} from "./goal-nudge-policy.js";
import {
  BOT_NUDGE_SPACING_MS,
  dailyCapUntil,
  decideAutoNudge,
  goalNudgeProgress,
  goalNudgeState,
  manualNudgeBlock,
  USER_DAILY_NUDGE_CAP,
} from "./goal-nudge-policy.js";

const NOW = new Date("2026-12-05T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

const goal = (overrides: Partial<NudgeGoalInput> = {}): NudgeGoalInput => ({
  itemId: "item-1",
  itemStatus: "open",
  status: "stalled",
  lastProgressAt: ago(3 * HOUR),
  progressAt: ago(3 * HOUR),
  nudgeAt: ago(HOUR),
  lapsesAt: null,
  nudgeOff: null,
  nudgePaused: false,
  hubHold: null,
  gaveUpAt: null,
  ...overrides,
});

const bot = (overrides: Partial<NudgeBotInput> = {}): NudgeBotInput => ({
  enabled: true,
  autoNudge: true,
  unavailable: false,
  busy: false,
  pendingAsk: false,
  lastOwnerMessageAt: null,
  ...overrides,
});

const sent = (
  createdAt: Date,
  overrides: Partial<GoalNudgeRecordInput> = {},
): GoalNudgeRecordInput => ({
  itemId: "item-1",
  kind: "auto",
  outcome: "sent",
  createdAt,
  ...overrides,
});

const input = (overrides: Partial<AutoNudgeInput> = {}): AutoNudgeInput => ({
  bot: bot(),
  settings: { autoNudge: true, pausedUntil: null, stallMinutes: 120 },
  goals: [goal()],
  records: [],
  accountRecords: [],
  ...overrides,
});

describe("decideAutoNudge gates", () => {
  it("nudges a stalled open goal past its nudge time", () => {
    expect(decideAutoNudge(input(), NOW)).toEqual({
      action: "nudge",
      itemId: "item-1",
      stalledSince: ago(3 * HOUR),
      records: [],
    });
  });

  it("does nothing while the Focus board switch is off", () => {
    expect(decideAutoNudge(input({ bot: bot({ enabled: false }) }), NOW)).toMatchObject({
      action: "wait",
      hold: "switch_off",
      checkAt: null,
    });
  });

  it("does nothing while the account's auto-nudge is off (the default)", () => {
    const decision = decideAutoNudge(
      input({ settings: { autoNudge: false, pausedUntil: null, stallMinutes: 120 } }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", hold: "auto_off", checkAt: null });
  });

  it("waits out a global pause and checks again when it ends", () => {
    const decision = decideAutoNudge(
      input({ settings: { autoNudge: true, pausedUntil: later(HOUR), stallMinutes: 120 } }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", hold: "paused", checkAt: later(HOUR) });
  });

  it("nudges again once a global pause has passed", () => {
    const decision = decideAutoNudge(
      input({ settings: { autoNudge: true, pausedUntil: ago(MIN), stallMinutes: 120 } }),
      NOW,
    );
    expect(decision.action).toBe("nudge");
  });

  it("leaves a bot whose own auto-nudge is paused", () => {
    expect(decideAutoNudge(input({ bot: bot({ autoNudge: false }) }), NOW)).toMatchObject({
      hold: "bot_paused",
      checkAt: null,
    });
  });

  it("leaves an unavailable bot (archived, paused Space, owner without model access)", () => {
    expect(decideAutoNudge(input({ bot: bot({ unavailable: true }) }), NOW)).toMatchObject({
      hold: "unavailable",
    });
  });

  it("leaves a goal paused on its own", () => {
    expect(decideAutoNudge(input({ goals: [goal({ nudgePaused: true })] }), NOW)).toEqual({
      action: "wait",
      hold: null,
      checkAt: null,
      records: [],
    });
  });

  it("leaves a goal whose structured hub ids are all unknown", () => {
    const decision = decideAutoNudge(
      input({ goals: [goal({ nudgeOff: "unknown_hub_ids" })] }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", checkAt: null });
  });

  it("never nudges a goal whose hub task waits on Nat", () => {
    const decision = decideAutoNudge(input({ goals: [goal({ hubHold: "needs_you" })] }), NOW);
    expect(decision).toMatchObject({ action: "wait", checkAt: null });
  });

  it("never nudges a goal whose hub task will start by itself", () => {
    const decision = decideAutoNudge(input({ goals: [goal({ hubHold: "will_start" })] }), NOW);
    expect(decision).toMatchObject({ action: "wait", checkAt: null });
  });

  it("never nudges a parked goal (D8)", () => {
    const decision = decideAutoNudge(
      input({ goals: [goal({ itemStatus: "parked", status: "parked" })] }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", checkAt: null });
  });

  it.each(["needs_you", "moving", "finished"] as const)("never nudges a %s goal", (status) => {
    expect(decideAutoNudge(input({ goals: [goal({ status })] }), NOW)).toMatchObject({
      action: "wait",
      checkAt: null,
    });
  });

  it("waits for a Waiting goal to lapse before nudging it", () => {
    const decision = decideAutoNudge(
      input({ goals: [goal({ status: "waiting", lapsesAt: later(HOUR) })] }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", hold: null, checkAt: later(HOUR) });
  });

  it("does not nudge before the stall threshold, and checks again at it", () => {
    const decision = decideAutoNudge(input({ goals: [goal({ nudgeAt: later(10 * MIN) })] }), NOW);
    expect(decision).toMatchObject({ action: "wait", hold: null, checkAt: later(10 * MIN) });
  });

  it("holds every goal while the bot has an active or waiting run", () => {
    expect(decideAutoNudge(input({ bot: bot({ busy: true }) }), NOW)).toMatchObject({
      hold: "busy",
      checkAt: null,
    });
  });

  it("holds every goal while a question card waits on an answer", () => {
    expect(decideAutoNudge(input({ bot: bot({ pendingAsk: true }) }), NOW)).toMatchObject({
      hold: "busy",
    });
  });

  it("waits the threshold after Nat last wrote in the bot's chat", () => {
    const decision = decideAutoNudge(
      input({ bot: bot({ lastOwnerMessageAt: ago(30 * MIN) }) }),
      NOW,
    );
    expect(decision).toMatchObject({ hold: "owner_active", checkAt: later(90 * MIN) });
  });

  it("nudges the stalled goal with the oldest progress first, one per nudge", () => {
    const decision = decideAutoNudge(
      input({
        goals: [
          goal({ itemId: "newer", lastProgressAt: ago(3 * HOUR) }),
          goal({ itemId: "older", lastProgressAt: ago(9 * HOUR) }),
        ],
      }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "nudge", itemId: "older" });
  });
});

describe("decideAutoNudge limits", () => {
  it("spaces nudges in a row at the threshold, then twice it, then four times it", () => {
    const stalled = [goal({ progressAt: ago(10 * HOUR) })];
    expect(
      decideAutoNudge(input({ goals: stalled, records: [sent(ago(3 * HOUR))] }), NOW),
    ).toMatchObject({
      action: "wait",
      checkAt: later(HOUR),
    });
    expect(
      decideAutoNudge(input({ goals: stalled, records: [sent(ago(4 * HOUR))] }), NOW).action,
    ).toBe("nudge");
    const two = [sent(ago(9 * HOUR)), sent(ago(7 * HOUR))];
    expect(decideAutoNudge(input({ goals: stalled, records: two }), NOW)).toMatchObject({
      checkAt: later(HOUR),
    });
  });

  it("gives up after three nudges without progress, recording it once", () => {
    const three = [sent(ago(20 * HOUR)), sent(ago(18 * HOUR)), sent(ago(14 * HOUR))];
    const stalled = goal({ progressAt: ago(21 * HOUR) });
    const first = decideAutoNudge(input({ goals: [stalled], records: three }), NOW);
    expect(first).toEqual({
      action: "wait",
      hold: null,
      checkAt: null,
      records: [{ itemId: "item-1", outcome: "gave_up" }],
    });
    const recorded = [...three, { ...sent(ago(MIN)), outcome: "gave_up" as const }];
    const marked = goal({ progressAt: ago(21 * HOUR), gaveUpAt: ago(MIN) });
    expect(decideAutoNudge(input({ goals: [marked], records: recorded }), NOW).records).toEqual([]);
  });

  it("stays given up once the nudges it counted are no longer read", () => {
    // The three nudges and the give-up record aged past the lookback: only the goal's mark is left.
    const marked = goal({ progressAt: ago(30 * 24 * HOUR), gaveUpAt: ago(20 * 24 * HOUR) });
    expect(decideAutoNudge(input({ goals: [marked], records: [] }), NOW)).toEqual({
      action: "wait",
      hold: null,
      checkAt: null,
      records: [],
    });
    expect(
      goalNudgeProgress(marked, [], { stallMinutes: 120, lastOwnerMessageAt: null }),
    ).toMatchObject({ autoInRow: 0, gaveUp: true, hold: "gave_up", dueAt: null });
  });

  it("nudges a given-up goal again after progress or a person's message", () => {
    const gaveUpAt = ago(20 * 24 * HOUR);
    const progressed = goal({ progressAt: ago(5 * HOUR), gaveUpAt });
    expect(decideAutoNudge(input({ goals: [progressed] }), NOW).action).toBe("nudge");
    const spoken = input({
      bot: bot({ lastOwnerMessageAt: ago(5 * HOUR) }),
      goals: [goal({ progressAt: ago(30 * 24 * HOUR), gaveUpAt })],
    });
    expect(decideAutoNudge(spoken, NOW).action).toBe("nudge");
  });

  it("does not count a nudge run's own reply or note edit as progress", () => {
    // progressAt leaves out the nudge run's own writes, so it stays before the nudges.
    const three = [sent(ago(20 * HOUR)), sent(ago(18 * HOUR)), sent(ago(14 * HOUR))];
    const decision = decideAutoNudge(
      input({
        goals: [goal({ lastProgressAt: ago(13 * HOUR), progressAt: ago(21 * HOUR) })],
        records: three,
      }),
      NOW,
    );
    expect(decision).toMatchObject({ action: "wait", checkAt: null });
  });

  it("starts counting again after real progress (a hub change, an item write by the bot)", () => {
    const three = [sent(ago(20 * HOUR)), sent(ago(18 * HOUR)), sent(ago(14 * HOUR))];
    const decision = decideAutoNudge(
      input({ goals: [goal({ progressAt: ago(5 * HOUR) })], records: three }),
      NOW,
    );
    expect(decision.action).toBe("nudge");
  });

  it("starts counting again after Nat writes in the chat", () => {
    const three = [sent(ago(20 * HOUR)), sent(ago(18 * HOUR)), sent(ago(14 * HOUR))];
    const decision = decideAutoNudge(
      input({
        bot: bot({ lastOwnerMessageAt: ago(13 * HOUR) }),
        goals: [goal({ progressAt: ago(21 * HOUR) })],
        records: three,
      }),
      NOW,
    );
    expect(decision.action).toBe("nudge");
  });

  it("starts counting again after a manual nudge", () => {
    const records = [
      sent(ago(20 * HOUR)),
      sent(ago(18 * HOUR)),
      sent(ago(14 * HOUR)),
      sent(ago(13 * HOUR), { kind: "manual" }),
    ];
    const decision = decideAutoNudge(
      input({ goals: [goal({ progressAt: ago(21 * HOUR) })], records }),
      NOW,
    );
    expect(decision.action).toBe("nudge");
  });

  it("sends at most one automatic nudge per bot in 30 minutes", () => {
    const decision = decideAutoNudge(
      input({
        goals: [goal()],
        records: [sent(ago(10 * MIN), { itemId: "other" })],
      }),
      NOW,
    );
    expect(decision).toMatchObject({
      hold: "bot_spacing",
      checkAt: new Date(ago(10 * MIN).getTime() + BOT_NUDGE_SPACING_MS),
    });
  });

  it("does not count a manual nudge of another goal against the bot spacing", () => {
    const decision = decideAutoNudge(
      input({ records: [sent(ago(10 * MIN), { itemId: "other", kind: "manual" })] }),
      NOW,
    );
    expect(decision.action).toBe("nudge");
  });

  it("stops a bot for a day after two failed nudge runs in a row", () => {
    const records = [
      sent(ago(5 * HOUR), { itemId: "a", runFailed: true }),
      sent(ago(2 * HOUR), { itemId: "b", runFailed: true }),
    ];
    expect(decideAutoNudge(input({ records }), NOW)).toMatchObject({
      hold: "failed_runs",
      checkAt: later(22 * HOUR),
    });
  });

  it("keeps nudging after one failed nudge run", () => {
    const records = [
      sent(ago(5 * HOUR), { itemId: "a" }),
      sent(ago(2 * HOUR), { itemId: "b", runFailed: true }),
    ];
    expect(decideAutoNudge(input({ records }), NOW).action).toBe("nudge");
  });

  it("caps an account at 20 automatic nudges a day, recording the cap once", () => {
    const accountRecords = Array.from({ length: USER_DAILY_NUDGE_CAP }, (_, index) =>
      sent(ago((23 - index) * HOUR), { itemId: `other-${index}` }),
    );
    const capped = decideAutoNudge(input({ accountRecords }), NOW);
    expect(capped).toEqual({
      action: "wait",
      hold: "daily_cap",
      checkAt: later(HOUR),
      records: [{ itemId: "item-1", outcome: "skipped_limit" }],
    });
    const recorded = [...accountRecords, { ...sent(ago(MIN)), outcome: "skipped_limit" as const }];
    expect(decideAutoNudge(input({ accountRecords: recorded }), NOW).records).toEqual([]);
  });

  it("does not count manual nudges or older sends against the daily cap", () => {
    const accountRecords = [
      ...Array.from({ length: USER_DAILY_NUDGE_CAP - 1 }, () => sent(ago(HOUR))),
      sent(ago(HOUR), { kind: "manual" }),
      sent(ago(25 * HOUR)),
    ];
    expect(dailyCapUntil(accountRecords, NOW)).toBeNull();
  });
});

describe("manualNudgeBlock", () => {
  const manual = (overrides: Partial<Parameters<typeof manualNudgeBlock>[0]> = {}) => ({
    bot: bot(),
    goal: goal(),
    records: [],
    ...overrides,
  });

  it("allows a nudge past every pause, the threshold, the backoff and a give-up", () => {
    const records = [sent(ago(5 * MIN)), sent(ago(4 * MIN)), sent(ago(2 * MIN))];
    expect(
      manualNudgeBlock(
        manual({ bot: bot({ autoNudge: false }), goal: goal({ nudgePaused: true }), records }),
        NOW,
      ),
    ).toBeNull();
  });

  it("refuses while the bot has an active or waiting run", () => {
    expect(manualNudgeBlock(manual({ bot: bot({ busy: true }) }), NOW)).toBe("busy");
  });

  it("refuses while a question card waits", () => {
    expect(manualNudgeBlock(manual({ bot: bot({ pendingAsk: true }) }), NOW)).toBe("busy");
  });

  it("refuses a parked goal", () => {
    expect(manualNudgeBlock(manual({ goal: goal({ itemStatus: "parked" }) }), NOW)).toBe("parked");
  });

  it("refuses a goal a hub task holds", () => {
    expect(manualNudgeBlock(manual({ goal: goal({ hubHold: "will_start" }) }), NOW)).toBe(
      "hub_holds",
    );
  });

  it("refuses a goal the bot marked as waiting on Nat, who clears the mark instead (D21)", () => {
    expect(manualNudgeBlock(manual({ goal: goal({ waitingOnNat: true }) }), NOW)).toBe(
      "waiting_on_nat",
    );
  });

  it("refuses with the switch off or the bot unavailable", () => {
    expect(manualNudgeBlock(manual({ bot: bot({ enabled: false }) }), NOW)).toBe("unavailable");
    expect(manualNudgeBlock(manual({ bot: bot({ unavailable: true }) }), NOW)).toBe("unavailable");
  });

  it("sends one per goal per minute, so a double tap sends one", () => {
    const records = [sent(ago(20_000), { kind: "manual" })];
    expect(manualNudgeBlock(manual({ records }), NOW)).toBe("too_soon");
    expect(manualNudgeBlock(manual({ records: [sent(ago(61_000))] }), NOW)).toBeNull();
  });
});

describe("goalNudgeState", () => {
  it("shows the nudges in a row, the last nudge and the goal's hold", () => {
    const records = [sent(ago(5 * HOUR)), sent(ago(2 * HOUR), { kind: "manual" }), sent(ago(HOUR))];
    expect(goalNudgeState(goal({ progressAt: ago(6 * HOUR) }), bot(), records, 120, NOW)).toEqual({
      autoInRow: 1,
      last: { kind: "auto", at: ago(HOUR).toISOString() },
      hold: null,
      manual: null,
    });
  });

  it("names the give-up", () => {
    const records = [sent(ago(9 * HOUR)), sent(ago(7 * HOUR)), sent(ago(3 * HOUR))];
    const progress = goalNudgeProgress(goal({ progressAt: ago(10 * HOUR) }), records, {
      stallMinutes: 120,
      lastOwnerMessageAt: null,
    });
    expect(progress).toMatchObject({ autoInRow: 3, gaveUp: true, hold: "gave_up", dueAt: null });
  });
});
