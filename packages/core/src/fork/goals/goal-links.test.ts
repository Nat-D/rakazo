import { describe, expect, it } from "vitest";
import {
  applyGoalLinkChange,
  hubTaskIdsOf,
  normalizeHubTaskIds,
  normalizeOfficeTaskId,
  normalizeOfficeTaskUrl,
  normalizeWaitingOnNat,
  parseGoalLinkArgs,
} from "./goal-links.js";

describe("goal link validators", () => {
  it("upper-cases and de-duplicates hub task ids", () => {
    expect(normalizeHubTaskIds([" t-12 ", "T-12", "T-2872"])).toEqual({
      value: ["T-12", "T-2872"],
    });
  });

  it("refuses ids that are not T- followed by 1 to 7 digits", () => {
    for (const bad of ["T-", "T-12345678", "X-12", "T12", "T-12a"])
      expect(normalizeHubTaskIds([bad]), bad).toHaveProperty("error");
    expect(normalizeHubTaskIds("T-12")).toHaveProperty("error");
  });

  it("caps a list at 20 ids", () => {
    const ids = Array.from({ length: 21 }, (_, i) => `T-${i + 1}`);
    expect(normalizeHubTaskIds(ids)).toHaveProperty("error");
    expect(normalizeHubTaskIds(ids.slice(0, 20))).toHaveProperty("value");
  });

  it("clears the office task id on an empty string and refuses control characters", () => {
    expect(normalizeOfficeTaskId("  ")).toEqual({ value: null });
    expect(normalizeOfficeTaskId("OT-7")).toEqual({ value: "OT-7" });
    expect(normalizeOfficeTaskId("a\nb")).toHaveProperty("error");
    expect(normalizeOfficeTaskId("x".repeat(101))).toHaveProperty("error");
  });

  it("keeps only https office links", () => {
    expect(normalizeOfficeTaskUrl("https://office.example/tasks/7")).toEqual({
      value: "https://office.example/tasks/7",
    });
    for (const bad of ["http://office.example/7", "javascript:alert(1)", "not a url"])
      expect(normalizeOfficeTaskUrl(bad), bad).toHaveProperty("error");
    expect(normalizeOfficeTaskUrl(`https://office.example/${"a".repeat(2_000)}`)).toHaveProperty(
      "error",
    );
    expect(normalizeOfficeTaskUrl("")).toEqual({ value: null });
  });
});

describe("parseGoalLinkArgs", () => {
  it("splits link fields from the arguments the scratchpad tool takes", () => {
    expect(
      parseGoalLinkArgs(
        { itemId: "i1", notes: "n", hubTaskIds: ["t-5"], officeTaskId: "" },
        "update",
      ),
    ).toEqual({
      change: { hubTaskIds: ["T-5"], officeTaskId: null },
      rest: { itemId: "i1", notes: "n" },
    });
  });

  it("refuses removals on add", () => {
    expect(parseGoalLinkArgs({ title: "x", removeHubTaskIds: ["T-1"] }, "add")).toHaveProperty(
      "error",
    );
  });
});

describe("applyGoalLinkChange", () => {
  const current = {
    hubTaskIds: ["T-1", "T-2"],
    officeTaskId: "OT-1",
    officeTaskUrl: null,
    waitingOnNat: null,
    waitingOnNatSince: null,
  };

  it("adds hub ids to the stored ones, then removes, and keeps untouched office fields", () => {
    expect(
      applyGoalLinkChange(current, { hubTaskIds: ["T-3", "T-1"], removeHubTaskIds: ["T-2"] }),
    ).toEqual({
      value: {
        hubTaskIds: ["T-1", "T-3"],
        officeTaskId: "OT-1",
        officeTaskUrl: null,
        waitingOnNat: null,
        waitingOnNatSince: null,
      },
    });
  });

  it("refuses a change that would link more than 20 hub tasks", () => {
    const full = { ...current, hubTaskIds: Array.from({ length: 20 }, (_, i) => `T-${i + 1}`) };
    expect(applyGoalLinkChange(full, { hubTaskIds: ["T-99"] })).toHaveProperty("error");
  });
});

describe("waitingOnNat (D21)", () => {
  const set = new Date("2026-12-05T08:00:00Z");
  const later = new Date("2026-12-05T12:00:00Z");
  const marked = {
    hubTaskIds: [],
    officeTaskId: null,
    officeTaskUrl: null,
    waitingOnNat: "plan PR #31",
    waitingOnNatSince: set,
  };
  const value = (result: ReturnType<typeof applyGoalLinkChange>) =>
    "value" in result ? result.value : result;

  it("trims the reason, clears it on an empty string and refuses a long or control-character one", () => {
    expect(normalizeWaitingOnNat("  plan PR #31 ")).toEqual({ value: "plan PR #31" });
    expect(normalizeWaitingOnNat("   ")).toEqual({ value: null });
    expect(normalizeWaitingOnNat("x".repeat(120))).toEqual({ value: "x".repeat(120) });
    expect(normalizeWaitingOnNat("x".repeat(121))).toHaveProperty("error");
    expect(normalizeWaitingOnNat("a\nb")).toHaveProperty("error");
    expect(normalizeWaitingOnNat(true)).toHaveProperty("error");
  });

  it("is a link field of both tools, so a call may set only it", () => {
    expect(parseGoalLinkArgs({ title: "t", waitingOnNat: " pick a plan " }, "add")).toEqual({
      change: { waitingOnNat: "pick a plan" },
      rest: { title: "t" },
    });
    expect(parseGoalLinkArgs({ itemId: "i1", waitingOnNat: "" }, "update")).toEqual({
      change: { waitingOnNat: null },
      rest: { itemId: "i1" },
    });
    expect(
      parseGoalLinkArgs({ itemId: "i1", waitingOnNat: "x".repeat(121) }, "update"),
    ).toHaveProperty("error");
  });

  it("sets the reason with its time", () => {
    expect(value(applyGoalLinkChange(null, { waitingOnNat: "plan PR #31" }, set))).toMatchObject({
      waitingOnNat: "plan PR #31",
      waitingOnNatSince: set,
    });
  });

  it("replaces a changed reason and restarts its time", () => {
    expect(
      value(applyGoalLinkChange(marked, { waitingOnNat: "merge PR #31" }, later)),
    ).toMatchObject({ waitingOnNat: "merge PR #31", waitingOnNatSince: later });
  });

  it("keeps the time when the same reason is set again", () => {
    expect(
      value(applyGoalLinkChange(marked, { waitingOnNat: "plan PR #31" }, later)),
    ).toMatchObject({ waitingOnNat: "plan PR #31", waitingOnNatSince: set });
  });

  it("clears the reason and its time together", () => {
    expect(value(applyGoalLinkChange(marked, { waitingOnNat: null }, later))).toMatchObject({
      waitingOnNat: null,
      waitingOnNatSince: null,
    });
  });

  it("leaves the reason and its time alone when the call omits it", () => {
    expect(value(applyGoalLinkChange(marked, { hubTaskIds: ["T-5"] }, later))).toMatchObject({
      hubTaskIds: ["T-5"],
      waitingOnNat: "plan PR #31",
      waitingOnNatSince: set,
    });
  });
});

describe("hubTaskIdsOf", () => {
  it("does not read the notes when the item has structured ids", () => {
    expect(hubTaskIdsOf({ title: "x", notes: "see T-9999" }, { hubTaskIds: ["T-1"] })).toEqual({
      ids: ["T-1"],
      fromNotes: false,
    });
  });

  it("falls back to ids written in the title or notes, marked as from notes", () => {
    expect(
      hubTaskIdsOf(
        {
          title: "Ship T-2871",
          notes:
            "Filed T-2872. Too short: T-12. Link: https://hub.example/tasks/T-2873 and XT-4444",
        },
        { hubTaskIds: [] },
      ),
    ).toEqual({ ids: ["T-2871", "T-2872", "T-2873"], fromNotes: true });
  });

  it("finds nothing in text without ids", () => {
    expect(hubTaskIdsOf({ title: "x", notes: "T-12345678" }, null)).toEqual({
      ids: [],
      fromNotes: false,
    });
  });
});
