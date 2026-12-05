import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../../helpers/helpers";
import { box, mockGoals, settle, setUpBots } from "./focus-fixtures";

// Fork only: Nat's rule (5 Dec 2026, docs/plans/focus-board.md "Phone entry point"). From 768 px
// up, Focus opens the sheet while the bots sidebar is the minimized rail (his Fold's inner screen
// is that wide) and the /app/focus page with the full sidebar. The sheet's width follows the
// screen (Nat, 5 Dec 2026): edge to edge below 640 px, then 92vw, capped at the page's 896 px.

/** max-w-4xl, the /app/focus page's content width. */
const PAGE_CONTENT_PX = 896;

const focusSheet = (page: Page) => page.getByRole("dialog", { name: "Focus" });

/**
 * The sheet is centred with a margin each side, wider than the old 512 px phone column, no wider
 * than the page's content, and its rows and chips use that width.
 */
async function expectSheetFitsScreen(page: Page, screenWidth: number) {
  const sheet = focusSheet(page);
  await settle(sheet);
  const shown = await box(sheet);
  expect(shown.width).toBeGreaterThan(512);
  expect(shown.width).toBeLessThanOrEqual(Math.min(PAGE_CONTENT_PX, screenWidth * 0.92) + 1);
  expect(shown.x).toBeGreaterThanOrEqual(8);
  expect(shown.x + shown.width).toBeLessThanOrEqual(screenWidth - 8);
  expect(Math.abs(shown.x + shown.width / 2 - screenWidth / 2)).toBeLessThan(2);
  if (screenWidth * 0.92 >= PAGE_CONTENT_PX) expect(shown.width).toBeCloseTo(PAGE_CONTENT_PX, 0);
  // Rows span the sheet, less its 16 px padding each side, borders and any scrollbar.
  const row = await box(sheet.locator("[data-goal-row]").first());
  expect(row.width).toBeGreaterThan(shown.width - 60);
  // Every bot chip fits in the row without scrolling sideways.
  const chips = sheet.locator("[data-focus-bot-chips]");
  expect(await chips.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
}

test.describe("on a phone at 390 px", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("the sheet runs edge to edge", async ({ page }) => {
    const bots = await setUpBots(page, "sheet-phone");
    await mockGoals(page, bots);
    await page.goto(`/app/${bots.chief}`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.locator("[data-fork-focus-button]:visible").first().tap();
    const sheet = focusSheet(page);
    await expect(sheet).toBeVisible();
    await expect(sheet.locator("[data-goal-row]")).toHaveCount(5);
    await settle(sheet);
    const shown = await box(sheet);
    expect(shown.x).toBeCloseTo(0, 0);
    expect(shown.width).toBeCloseTo(390, 0);
  });
});

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 880, height: 1000 },
]) {
  test.describe(`at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("the mini rail opens the sheet with bot chips, the full sidebar opens the page", async ({
      page,
    }, testInfo) => {
      const bots = await setUpBots(page, `wide-${viewport.width}`);
      await mockGoals(page, bots);
      await page.goto(`/app/${bots.chief}`);
      await page.getByTestId("minimize-bots-sidebar").click();
      await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");

      await page.locator("[data-fork-focus-button]").click();
      const sheet = focusSheet(page);
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
      await expect(sheet.locator('[data-focus-bot-chip="all"]')).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(sheet.locator(`[data-focus-bot-chip="${bots.research}"]`)).toBeVisible();
      await expect(sheet.locator("[data-goal-row]")).toHaveCount(5);
      await expectSheetFitsScreen(page, viewport.width);
      await captureScreenshot(page, testInfo, `fork-focus-sheet-${viewport.width}`);

      await sheet.locator(`[data-focus-bot-chip="${bots.research}"]`).click();
      await expect(sheet.locator("[data-goal-row]")).toHaveCount(1);

      // With the full sidebar the same button opens the page.
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      await page.getByTestId("restore-bots-sidebar").click();
      await page.locator("[data-fork-focus-button]").click();
      await expect(page).toHaveURL(/\/app\/focus$/);
      await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();
      await expect(sheet).toHaveCount(0);
    });
  });
}
