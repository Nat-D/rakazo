import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, rpc } from "../../helpers/helpers";
import { badge, box, mockGoals, setUpBots, tile } from "./focus-fixtures";

// Fork only: the goal badge on the phone rail (docs/plans/focus-board.md, PR 2).
test.skip(({ browserName }) => browserName !== "chromium", "isMobile needs Chromium");
test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test("the badge sits on the rail avatar, opens the bot's goals, and leaves the tile as it was", async ({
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
  await expect(research.locator("[data-roster-unread-dot]")).toBeVisible();
  await expect(research).toHaveAttribute("data-roster-unread", "true");
  await captureScreenshot(page, testInfo, "fork-focus-phone-badge");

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

  await research.tap();
  await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
});

/** The header buttons that are on screen, so the drawer and the rail never count twice. */
const shown = (page: Page, selector: string) => page.locator(`${selector}:visible`);

// Nat's decision (5 Dec 2026): Focus behaves the same at every width, so the phone gets the header
// button beside Activity, and the footer menu has no Focus entry.
test("with the rail off the Focus button sits beside Activity in the drawer and opens the board", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "phone-drawer");
  await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByTestId("minimize-bots-sidebar")).toBeVisible();

  const focus = shown(page, "[data-fork-focus-button]");
  const activity = shown(page, "[data-activity-mode]");
  await expect(focus).toHaveCount(1);
  await expect(focus).toHaveAccessibleName("Focus");
  const focusBox = await box(focus);
  const activityBox = await box(activity);
  // Same size and row as its neighbour, immediately before it.
  expect(focusBox.width).toBeCloseTo(activityBox.width, 0);
  expect(focusBox.height).toBeCloseTo(activityBox.height, 0);
  expect(focusBox.y).toBeCloseTo(activityBox.y, 0);
  expect(focusBox.x + focusBox.width).toBeLessThanOrEqual(activityBox.x);
  expect(activityBox.x - (focusBox.x + focusBox.width)).toBeLessThan(12);
  // The header still fits: nothing wraps or runs past the drawer or the screen.
  const drawer = await box(page.getByTestId("bots-sidebar"));
  for (const selector of [
    '[data-testid="minimize-bots-sidebar"]',
    '[data-testid="sidebar-search-trigger"]',
    "[data-fork-focus-button]",
    "[data-activity-mode]",
    '[data-testid="create-menu-trigger"]',
  ]) {
    const control = shown(page, selector);
    if ((await control.count()) === 0) continue;
    const controlBox = await box(control);
    expect(controlBox.y, selector).toBeCloseTo(activityBox.y, 0);
    expect(controlBox.x, selector).toBeGreaterThanOrEqual(drawer.x);
    expect(controlBox.x + controlBox.width, selector).toBeLessThanOrEqual(
      Math.min(drawer.x + drawer.width, 390),
    );
  }
  await captureScreenshot(page, testInfo, "fork-focus-phone-header");

  // The footer menu no longer lists Focus.
  await page.getByTestId("user-menu-trigger").click();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.locator("[data-fork-focus-menu-item]")).toHaveCount(0);

  // A fresh load, so closing the menu cannot take the drawer with it.
  await page.reload();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await focus.tap();
  await expect(page).toHaveURL(/\/app\/focus$/);
  await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();
});

test("with the rail on the Focus button sits in the rail like its neighbours and opens the board", async ({
  page,
}, testInfo) => {
  const bots = await setUpBots(page, "phone-rail");
  await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("minimize-bots-sidebar").click();
  const rail = page.getByTestId("bots-sidebar");
  await expect(rail).toHaveCSS("width", "72px");

  const focus = shown(page, "[data-fork-focus-button]");
  await expect(focus).toHaveCount(1);
  const railBox = await box(rail);
  const focusBox = await box(focus);
  // The mini header has no Activity; its rail neighbours are the toggle and Create.
  for (const neighbour of ["restore-bots-sidebar", "create-menu-trigger"]) {
    const neighbourBox = await box(shown(page, `[data-testid="${neighbour}"]`));
    expect(focusBox.width, neighbour).toBeCloseTo(neighbourBox.width, 0);
    expect(focusBox.height, neighbour).toBeCloseTo(neighbourBox.height, 0);
    expect(focusBox.x, neighbour).toBeCloseTo(neighbourBox.x, 0);
  }
  expect(focusBox.x).toBeGreaterThanOrEqual(railBox.x);
  expect(focusBox.x + focusBox.width).toBeLessThanOrEqual(railBox.x + railBox.width);
  await captureScreenshot(page, testInfo, "fork-focus-phone-rail-button");

  await focus.tap();
  await expect(page).toHaveURL(/\/app\/focus$/);
  await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();
});
