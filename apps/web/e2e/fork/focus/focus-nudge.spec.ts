import { expect, test } from "@playwright/test";
import { GOAL_NUDGE_NOTICES } from "@rakazo/contracts/fork";
import { captureScreenshot, rpc } from "../../helpers/helpers";
import { serverFocusEnabled, setUpBots } from "./focus-fixtures";

// Fork only: goal nudges (docs/plans/focus-board.md, PR 4).
test.use({ viewport: { width: 1400, height: 900 } });

// The text the server posts, from its one source, so neither check below can drift from it.
const MANUAL_NOTICE = GOAL_NUDGE_NOTICES.manual;

test("a manual nudge posts a marked system row, and auto-nudge starts off", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "nudge");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  await rpc(page, "scratchpad/create", { botId: bots.chief, title: "Write the launch notes" });
  await page.goto("/app/focus");

  // D2: the account's auto-nudge switch is off until turned on; its pause and threshold wait.
  const autoNudge = page.locator("[data-focus-auto-nudge]");
  await expect(autoNudge).toBeVisible();
  await expect(autoNudge).not.toBeChecked();
  await expect(page.locator("[data-focus-pause-menu]")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "fork-focus-nudge-controls");

  const row = page.locator("main [data-goal-row]", { hasText: "Write the launch notes" });
  await expect(row).toHaveAttribute("data-goal-status", "stalled");
  await row.getByRole("button", { name: "Nudge", exact: true }).click();
  await expect(row).toContainText("Nudged by hand");

  await page.goto(`/app/${bots.chief}`);
  // A system row, never a message that looks like the person wrote it (D3).
  await expect(page.getByText(MANUAL_NOTICE)).toBeVisible();
  await expect(
    page.locator('[data-testid="message-user-bubble"]', { hasText: MANUAL_NOTICE }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "fork-focus-nudge-system-row");
});

test("auto-nudge controls appear once it is switched on", async ({ page }) => {
  await setUpBots(page, "auto");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  await page.goto("/app/focus");
  await page.locator("[data-focus-auto-nudge]").click();
  await expect(page.locator("[data-focus-auto-nudge]")).toBeChecked();
  await expect(page.locator("[data-focus-pause-menu]")).toBeVisible();
  const settings = await rpc<{ autoNudge: boolean; stallMinutes: number }>(
    page,
    "goals/nudgeSettings",
    {},
  );
  expect(settings).toMatchObject({ autoNudge: true, stallMinutes: 120 });
});

test("with the switch off nothing of nudges appears and the nudge RPC refuses", async ({
  page,
}) => {
  const bots = await setUpBots(page, "nudge-off");
  test.skip(await serverFocusEnabled(page), "needs FORK_FOCUS_BOARD unset on the API");
  const item = await rpc<{ id: string }>(page, "scratchpad/create", {
    botId: bots.chief,
    title: "Write the launch notes",
  });
  const refused = await page.request.post("/rpc/goals/nudge", {
    data: { json: { itemId: item.id } },
  });
  expect(refused.ok()).toBe(false);
  await page.goto(`/app/${bots.chief}`);
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await expect(page.locator("[data-focus-auto-nudge]")).toHaveCount(0);
  await expect(page.getByText(MANUAL_NOTICE)).toHaveCount(0);
});
