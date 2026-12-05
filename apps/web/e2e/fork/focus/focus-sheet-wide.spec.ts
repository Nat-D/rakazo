import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../../helpers/helpers";
import { box, mockGoals, setUpBots } from "./focus-fixtures";

// Fork only: Nat's rule (5 Dec 2026, docs/plans/focus-board.md "Phone entry point"). From 768 px
// up, Focus opens the sheet while the bots sidebar is the minimized rail (his Fold's inner screen
// is that wide) and the /app/focus page with the full sidebar.

const focusSheet = (page: Page) => page.getByRole("dialog", { name: "Focus" });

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
      // Centred and capped, never edge to edge.
      const shown = await box(sheet);
      expect(shown.width).toBeLessThanOrEqual(512);
      expect(Math.abs(shown.x + shown.width / 2 - viewport.width / 2)).toBeLessThan(2);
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
