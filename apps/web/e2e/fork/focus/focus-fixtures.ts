import { randomUUID } from "node:crypto";
import type { Locator, Page, Route } from "@playwright/test";
import { expect } from "@playwright/test";
import { activeBotId, completeOnboarding, rpc, signup } from "../../helpers/helpers";

// Fork only: the Focus board (docs/plans/focus-board.md, PR 2).

/** Playwright's errors for a fetch or route cut off because the page or context closed. */
function isTeardownError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /Response has been disposed|Target page, context or browser has been closed/.test(message);
}

/** Skips the model and integration steps, as the phone rail spec does. */
async function prepareOnboarding(page: Page) {
  await page.route("**/rpc/me", async (route) => {
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { json: Record<string, unknown> };
      await route.fulfill({ response, json: { json: { ...body.json, needsModel: false } } });
    } catch (error) {
      // A /rpc/me refetch still in flight when the test ends loses its response at teardown;
      // there is no page left to answer, so only that case is ignored.
      if (!isTeardownError(error)) throw error;
    }
  });
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: false,
          needsSetup: false,
          providers: [],
          webUrl: "https://example.test/integrations/setup",
        },
      },
    }),
  );
}

export type FocusBots = { chief: string; research: string };

export async function setUpBots(page: Page, label: string): Promise<FocusBots> {
  await prepareOnboarding(page);
  await signup(
    page,
    `focus-${label}-${Date.now()}-${randomUUID().slice(0, 8)}@rakazo.test`,
    "password12",
    "Focus Test",
  );
  await completeOnboarding(page);
  const chief = activeBotId(page);
  const research = (
    await rpc<{ id: string }>(page, "bots/create", {
      name: "Research",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      computerMode: "team",
    })
  ).id;
  return { chief, research };
}

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

function goal(
  itemId: string,
  botId: string,
  fields: Record<string, unknown> & { status: string; reason: Record<string, unknown> },
) {
  return {
    itemId,
    botId,
    title: itemId,
    itemStatus: "open",
    lastProgressAt: inHours(-3),
    wakesAt: null,
    lapsesAt: null,
    nudgeAt: null,
    nudgeOff: null,
    nudgePaused: false,
    nudge: { autoInRow: 0, last: null, hold: null, manual: null },
    canNudge: true,
    hubTasks: [],
    officeTaskId: null,
    officeTaskUrl: null,
    waitingOnNat: null,
    ...fields,
  };
}

/** Goals in every status across two bots, as `goals.list` returns them (worst first). */
export function goalFixture({ chief, research }: FocusBots) {
  const goals = [
    goal("Answer the vendor question", chief, {
      status: "needs_you",
      reason: { kind: "hub_needs_you", taskId: "T-2880" },
      hubTasks: [{ id: "T-2880", state: "needs_input", fromNotes: false, url: null }],
    }),
    goal("Ship the billing export", chief, {
      status: "stalled",
      reason: { kind: "nothing_scheduled" },
      lastProgressAt: inHours(-5),
      officeTaskId: "OT-17",
      officeTaskUrl: "https://office.example.test/tasks/17",
    }),
    goal("Fix the flaky import test", research, {
      status: "stalled",
      reason: { kind: "nothing_scheduled" },
      nudgeOff: "unknown_hub_ids",
      nudgePaused: true,
      hubTasks: [{ id: "T-2872", state: "unknown", fromNotes: false, url: null }],
    }),
    goal("Draft the weekly report", chief, {
      status: "waiting",
      reason: { kind: "follow_up", at: inHours(2) },
      wakesAt: inHours(2),
      lapsesAt: inHours(2),
    }),
    goal("Refactor the parser", chief, { status: "moving", reason: { kind: "run_active" } }),
    goal("Migrate old notes", chief, {
      status: "parked",
      itemStatus: "parked",
      reason: { kind: "parked" },
    }),
  ];
  const botRows = [{ botId: research, status: "moving", reason: "working_no_goal" }];
  const marks = (botId: string) =>
    [
      ...goals.filter((row) => row.botId === botId && row.itemStatus === "open"),
      ...botRows.filter((row) => row.botId === botId),
    ].map((row) => ({ status: row.status, lapsesAt: "lapsesAt" in row ? row.lapsesAt : null }));
  return {
    goals,
    botRows,
    summary: {
      enabled: true,
      bots: [
        { botId: chief, marks: marks(chief) },
        { botId: research, marks: marks(research) },
      ],
    },
  };
}

export const fulfill = (route: Route, json: unknown) =>
  route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) });

/**
 * Answers the goal reads with the fixture, so the board shows every status without real runs.
 * Returns the pause requests the page sent.
 */
export async function mockGoals(page: Page, bots: FocusBots) {
  const fixture = goalFixture(bots);
  const pauses: unknown[] = [];
  await page.route("**/rpc/goals/summary", (route) => fulfill(route, fixture.summary));
  await page.route("**/rpc/goals/list", (route) => {
    const input = (route.request().postDataJSON() as { json?: { botId?: string } } | null)?.json;
    const forBot = <T extends { botId: string }>(rows: T[]) =>
      input?.botId ? rows.filter((row) => row.botId === input.botId) : rows;
    return fulfill(route, {
      goals: forBot(fixture.goals),
      botRows: forBot(fixture.botRows),
      stallMinutes: 120,
    });
  });
  await page.route("**/rpc/goals/nudgeSettings", (route) =>
    fulfill(route, {
      autoNudge: false,
      pausedUntil: null,
      stallMinutes: 120,
      capUntil: null,
      pausedBotIds: [],
    }),
  );
  await page.route("**/rpc/goals/setNudgePaused", (route) => {
    pauses.push((route.request().postDataJSON() as { json: unknown }).json);
    return fulfill(route, { ok: true });
  });
  return { fixture, pauses };
}

/** What the server says about the switch, read through the app's own RPC. */
export async function serverFocusEnabled(page: Page): Promise<boolean> {
  return (await rpc<{ enabled: boolean }>(page, "goals/summary", {})).enabled;
}

export function tile(page: Page, botId: string): Locator {
  return page.locator(`[data-roster-bot-id="${botId}"]`);
}

export function badge(page: Page, botId: string): Locator {
  return page.locator(`[data-goal-badge-bot="${botId}"]`);
}

export async function box(locator: Locator) {
  const measured = await locator.boundingBox();
  if (!measured) throw new Error("no box");
  return measured;
}

/**
 * Waits for the CSS transitions and animations on the element and every ancestor (the drawer
 * slide, the rail width) to finish, so later measurements see the final layout. Endless
 * animations, such as spinners, and scroll-driven ones (the roster's scroll fade, which follows a
 * ScrollTimeline and never finishes) are skipped. The wait is bounded: if time-based animations
 * are still running after `timeout` ms, it fails and names them instead of hanging the test.
 */
export async function settle(locator: Locator, timeout = 10_000) {
  await locator.evaluate(async (element, timeout) => {
    const deadline = performance.now() + timeout;
    for (;;) {
      const running: Animation[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        for (const animation of node.getAnimations()) {
          const end = animation.effect?.getComputedTiming().endTime;
          if (
            animation.playState === "running" &&
            end !== Infinity &&
            animation.timeline instanceof DocumentTimeline
          )
            running.push(animation);
        }
      }
      if (running.length === 0) return;
      const left = deadline - performance.now();
      const names = running.map((animation) =>
        animation instanceof CSSAnimation
          ? animation.animationName
          : animation instanceof CSSTransition
            ? `transition:${animation.transitionProperty}`
            : animation.id || "animation",
      );
      if (left <= 0)
        throw new Error(`settle: still running after ${timeout}ms: ${names.join(", ")}`);
      await Promise.race([
        Promise.all(running.map((animation) => animation.finished.catch(() => undefined))),
        new Promise((resolve) => setTimeout(resolve, left)),
      ]);
    }
  }, timeout);
}

/** The goal rows in the order the board shows them. */
export async function rowStatuses(page: Page) {
  return page
    .locator("main [data-goal-row]:visible")
    .evaluateAll((rows) =>
      rows.map((row) => [
        row.querySelector("p")?.textContent ?? "",
        row.getAttribute("data-goal-status"),
      ]),
    );
}

export async function expectNoFocusUi(page: Page) {
  await expect(page.locator("[data-fork-focus-button]")).toHaveCount(0);
  await expect(page.locator("[data-goal-badge]")).toHaveCount(0);
}
