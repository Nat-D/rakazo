import { expect, test } from "@playwright/test";
import { captureScreenshot, rpc } from "../../helpers/helpers";
import { fulfill, mockGoals, serverFocusEnabled, setUpBots } from "./focus-fixtures";

// Fork only: D21, a bot's waiting-on-Nat mark (docs/plans/focus-board.md).
test.use({ viewport: { width: 1400, height: 900 } });

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

function marked(itemId: string, botId: string, since: string) {
  return {
    itemId,
    botId,
    title: itemId,
    itemStatus: "open",
    status: "needs_you",
    reason: { kind: "waiting_on_nat" },
    lastProgressAt: hoursAgo(8),
    wakesAt: null,
    lapsesAt: null,
    nudgeAt: null,
    nudgeOff: null,
    nudgePaused: false,
    nudge: { autoInRow: 0, last: null, hold: null, manual: "waiting_on_nat" },
    canNudge: true,
    hubTasks: [],
    officeTaskId: null,
    officeTaskUrl: null,
    waitingOnNat: { reason: "plan PR #31", since },
  };
}

test("a goal the bot marked shows Needs you with its reason and age, and Not waiting on me clears it", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "waiting");
  await mockGoals(page, bots);
  const goals = [
    marked("Approve the plan", bots.chief, hoursAgo(6)),
    marked("Pick the vendor", bots.chief, hoursAgo(80)),
  ];
  const clears: unknown[] = [];
  await page.route("**/rpc/goals/list", (route) =>
    fulfill(route, { goals, botRows: [], stallMinutes: 120 }),
  );
  await page.route("**/rpc/goals/clearWaitingOnNat", (route) => {
    clears.push((route.request().postDataJSON() as { json: unknown }).json);
    return fulfill(route, { ok: true });
  });
  await page.goto("/app/focus");

  const fresh = page.locator('[data-goal-row="Approve the plan"]');
  await expect(fresh).toHaveAttribute("data-goal-status", "needs_you");
  await expect(fresh.locator("[data-goal-waiting-on-nat]")).toHaveText(
    "Waiting on Nat: plan PR #31",
  );
  await expect(fresh.locator("[data-goal-waiting-age]")).toHaveText("6 h");
  // After 3 days the reason is muted and asks for a check; it stays Needs you.
  const old = page.locator('[data-goal-row="Pick the vendor"]');
  await expect(old).toHaveAttribute("data-goal-status", "needs_you");
  await expect(old.locator("[data-goal-waiting-check]")).toBeVisible();
  await expect(old.locator("[data-goal-waiting-stale]")).toHaveText("Check this is still true");
  await expect(page.locator('[data-focus-count="needs_you"]')).toContainText("2");
  // Never nudged: the Nudge button says why.
  await expect(fresh.getByRole("button", { name: "Nudge", exact: true })).toBeDisabled();
  await captureScreenshot(page, testInfo, "fork-focus-waiting-on-nat");

  await fresh.getByRole("button", { name: "Not waiting on me" }).click();
  await expect.poll(() => clears).toEqual([{ itemId: "Approve the plan" }]);
});

test("Not waiting on me on a goal without a mark answers ok and posts nothing", async ({
  page,
}) => {
  const bots = await setUpBots(page, "waiting-server");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  const item = await rpc<{ id: string }>(page, "scratchpad/create", {
    botId: bots.chief,
    title: "Write the launch notes",
  });
  await expect(rpc(page, "goals/clearWaitingOnNat", { itemId: item.id })).resolves.toEqual({
    ok: true,
  });
  await page.goto(`/app/${bots.chief}`);
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await expect(page.getByText("Waiting on Nat", { exact: false })).toHaveCount(0);
});

test("with the switch off the clear RPC refuses", async ({ page }) => {
  const bots = await setUpBots(page, "waiting-off");
  test.skip(await serverFocusEnabled(page), "needs FORK_FOCUS_BOARD unset on the API");
  const item = await rpc<{ id: string }>(page, "scratchpad/create", {
    botId: bots.chief,
    title: "Write the launch notes",
  });
  const refused = await page.request.post("/rpc/goals/clearWaitingOnNat", {
    data: { json: { itemId: item.id } },
  });
  expect(refused.ok()).toBe(false);
});
