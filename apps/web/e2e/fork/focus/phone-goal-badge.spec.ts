import { expect, test } from "@playwright/test";
import { captureScreenshot, rpc } from "../../helpers/helpers";
import { badge, box, mockGoals, setUpBots, tile } from "./focus-fixtures";

// Fork only: the goal badge on the phone rail (docs/plans/focus-board.md, PR 2).
test.skip(({ browserName }) => browserName !== "chromium", "isMobile needs Chromium");
test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test("the badge sits on the rail avatar as a mark, and a tap on it opens the bot's chat", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "phone");
  await mockGoals(page, bots);
  await rpc(page, "threads/markUnread", { botId: bots.research });
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");

  const research = tile(page, bots.research);
  const avatar = await box(research.locator("span.relative").first());
  const mark = await box(badge(page, bots.research));
  expect(mark.x + mark.width / 2).toBeLessThan(avatar.x + avatar.width / 2);
  expect(mark.y + mark.height / 2).toBeGreaterThan(avatar.y + avatar.height / 2);
  await expect(badge(page, bots.research)).toHaveAttribute("data-goal-badge", "stalled");
  await expect(research.locator("[data-roster-unread-dot]")).toBeVisible();
  await expect(research).toHaveAttribute("data-roster-unread", "true");
  await captureScreenshot(page, testInfo, "fork-focus-phone-badge");

  // Nat, 5 Dec 2026: in the mini rail the badge is display-only. It is no control, and a tap
  // on its spot goes to the tile's chat button, not the goal sheet.
  await expect(page.locator("button[data-goal-badge]")).toHaveCount(0);
  await page.touchscreen.tap(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
  await expect(page.getByRole("dialog", { name: "Goals" })).toHaveCount(0);
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");
});

test("the badge in the full list opens the bot's goals in a sheet", async ({ page }, testInfo) => {
  const bots = await setUpBots(page, "phone-list");
  await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();

  await badge(page, bots.research).tap();
  const sheet = page.getByRole("dialog", { name: "Goals" });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator("[data-goal-row]")).toHaveCount(1);
  await expect(sheet).toContainText("Fix the flaky import test");
  await expect(sheet).toContainText("Working, no goal linked");
  await captureScreenshot(page, testInfo, "fork-focus-phone-goal-sheet");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
});

test("the phone menu opens the board", async ({ page }) => {
  const bots = await setUpBots(page, "phone-menu");
  await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("user-menu-trigger").click();
  await page.locator("[data-fork-focus-menu-item]").click();
  await expect(page).toHaveURL(/\/app\/focus$/);
  await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();
});
