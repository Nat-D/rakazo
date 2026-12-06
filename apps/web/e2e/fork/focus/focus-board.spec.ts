import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, rpc } from "../../helpers/helpers";
import {
  badge,
  box,
  mockGoals,
  rowStatuses,
  serverFocusEnabled,
  setUpBots,
  tile,
} from "./focus-fixtures";

// Fork only: the Focus board page and the desktop badge (docs/plans/focus-board.md, PR 2).
test.use({ viewport: { width: 1400, height: 900 } });

const chip = (page: Page, botId: string) => page.locator(`main [data-focus-bot-chip="${botId}"]`);

test("the board lists goals worst first under their bots, with chips and pauses", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "board");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  const { pauses } = await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.locator("[data-fork-focus-button]").click();
  await expect(page).toHaveURL(/\/app\/focus$/);
  await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();

  await expect
    .poll(() => rowStatuses(page))
    .toEqual([
      ["Answer the vendor question", "needs_you"],
      ["Ship the billing export", "stalled"],
      ["Draft the weekly report", "waiting"],
      ["Refactor the parser", "moving"],
      ["Fix the flaky import test", "stalled"],
    ]);
  await expect(page.locator(`[data-focus-bot="${bots.research}"] h2`)).toHaveText("Research");
  await expect(page.locator(`[data-bot-goal-row="${bots.research}"]`)).toContainText(
    "Working, no goal linked",
  );
  await expect(page.locator('[data-focus-count="stalled"]')).toContainText("2");

  // Status is an icon and a word, never colour alone.
  await expect(page.locator('[data-goal-row="Ship the billing export"]')).toContainText("Stalled");
  await expect(page.locator('[data-goal-row="Ship the billing export"]')).toContainText(
    "Nothing scheduled",
  );
  const office = page.getByRole("link", { name: "OT-17" });
  await expect(office).toHaveAttribute("rel", "noopener noreferrer");
  await expect(page.locator('[data-hub-chip="T-2880"]')).toBeVisible();
  const unknownHub = page.locator('[data-goal-row="Fix the flaky import test"]');
  await expect(unknownHub).toContainText("T-2872");
  await expect(unknownHub).toContainText("unknown");
  await expect(unknownHub).toContainText("Nudge off: unknown hub ids");
  await expect(unknownHub).toContainText("Auto-nudge paused");
  await captureScreenshot(page, testInfo, "fork-focus-board");

  // The parked group stays folded until opened.
  await expect(page.locator('[data-goal-row="Migrate old notes"]')).toBeHidden();
  await page.locator("[data-focus-parked] button").click();
  await expect(page.locator('[data-goal-row="Migrate old notes"]')).toBeVisible();

  await page.getByRole("button", { name: "Hide moving" }).click();
  await expect(page.locator('[data-goal-row="Refactor the parser"]')).toHaveCount(0);
  await expect(page.locator(`[data-bot-goal-row="${bots.research}"]`)).toHaveCount(0);

  await page
    .locator('[data-goal-row="Ship the billing export"]')
    .getByRole("button", { name: "Pause auto-nudge for this goal" })
    .click();
  await expect.poll(() => pauses).toEqual([{ itemId: "Ship the billing export", paused: true }]);
});

test("the badge sits on the avatar in the list and the mini rail, the rail's Focus opens a sheet, and the list badge opens the board", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "badge");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  await mockGoals(page, bots);
  await rpc(page, "threads/markUnread", { botId: bots.research });
  await page.goto(`/app/${bots.chief}`);

  // D9: Chief's worst is Needs you, Research's is Stalled; the unread dot stays as it was.
  await expect(badge(page, bots.chief)).toHaveAttribute("data-goal-badge", "needs_you");
  await expect(badge(page, bots.chief)).toHaveAccessibleName("1 goal needs you. Show goals");
  await expect(badge(page, bots.research)).toHaveAttribute("data-goal-badge", "stalled");
  await expect(tile(page, bots.research).locator("[data-roster-unread-dot]")).toBeVisible();
  // The badge is its own control, never inside the tile's button.
  await expect(tile(page, bots.chief).locator("[data-goal-badge]")).toHaveCount(0);

  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");
  await expect(page.locator("[data-fork-focus-button]")).toBeVisible();
  const avatar = await box(tile(page, bots.research).locator("span.relative").first());
  const mark = await box(badge(page, bots.research));
  // Leading-bottom corner: the trailing corners keep the error and unread dots.
  expect(mark.x + mark.width / 2).toBeLessThan(avatar.x + avatar.width / 2);
  expect(mark.y + mark.height / 2).toBeGreaterThan(avatar.y + avatar.height / 2);
  const unread = await box(tile(page, bots.research).locator("[data-roster-unread-dot]"));
  expect(unread.x).toBeGreaterThan(avatar.x + avatar.width / 2);
  await captureScreenshot(page, testInfo, "fork-focus-badge-mini-rail");

  // Nat, 5 Dec 2026: in the mini rail the badge is display-only; a click on it opens the chat.
  await expect(page.locator("button[data-goal-badge]")).toHaveCount(0);
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));

  // With the mini rail on, Focus opens as a sheet at any width (Nat, 5 Dec 2026).
  await page.locator("[data-fork-focus-button]").click();
  const focusSheet = page.getByRole("dialog", { name: "Focus" });
  await expect(focusSheet.locator("[data-goal-row]")).toHaveCount(5);
  await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
  await page.keyboard.press("Escape");
  await expect(focusSheet).toBeHidden();

  // In the list the badge is still a button; with the full sidebar it opens the board on that bot.
  await page.getByTestId("restore-bots-sidebar").click();
  await badge(page, bots.research).click();
  await expect(page).toHaveURL(new RegExp(`/app/focus\\?bot=${bots.research}$`));
  await expect.poll(() => rowStatuses(page)).toEqual([["Fix the flaky import test", "stalled"]]);
  // The bot chips follow ?bot=, and All clears it.
  await expect(chip(page, bots.research)).toHaveAttribute("aria-pressed", "true");
  await chip(page, "all").click();
  await expect(page).toHaveURL(/\/app\/focus$/);
  await expect(page.locator("main [data-goal-row]:visible")).toHaveCount(5);
  await chip(page, bots.chief).click();
  await expect(page).toHaveURL(new RegExp(`/app/focus\\?bot=${bots.chief}$`));
  await expect(page.locator("main [data-goal-row]:visible")).toHaveCount(4);
  await expect(chip(page, bots.chief)).toHaveAttribute("data-focus-bot-chip-status", "needs_you");
});

test.describe("at 768 px", () => {
  test.use({ viewport: { width: 768, height: 900 } });

  test("the mini rail keeps the Focus button, which opens a sheet, and the badge as a mark", async ({
    page,
  }) => {
    const bots = await setUpBots(page, "768");
    test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
    await mockGoals(page, bots);
    await page.goto(`/app/${bots.chief}`);
    await page.getByTestId("minimize-bots-sidebar").click();
    await expect(page.locator("[data-fork-focus-button]")).toBeVisible();
    await expect(badge(page, bots.research)).toBeVisible();
    // A click on the badge's spot opens the bot's chat (Nat, 5 Dec 2026).
    const mark = await box(badge(page, bots.research));
    await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
    await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
    // Goals stay one click away on the Focus button, as a sheet while the rail is minimized.
    await page.locator("[data-fork-focus-button]").click();
    await expect(page.getByRole("dialog", { name: "Focus" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
  });
});

test("a goal written through the app reaches the board from the server", async ({ page }) => {
  const bots = await setUpBots(page, "server");
  test.skip(!(await serverFocusEnabled(page)), "needs FORK_FOCUS_BOARD=on on the API");
  await rpc(page, "scratchpad/create", { botId: bots.chief, title: "Write the launch notes" });
  await page.goto("/app/focus");
  const row = page.locator("main [data-goal-row]", { hasText: "Write the launch notes" });
  // Nothing will wake the bot for a new item: it is Stalled until the bot moves it (D7).
  await expect(row).toHaveAttribute("data-goal-status", "stalled");
  await row.getByRole("button", { name: "Pause auto-nudge for this goal" }).click();
  await expect(row).toContainText("Auto-nudge paused");
});
