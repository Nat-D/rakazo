import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../../helpers/helpers";
import { badge, box, mockGoals, settle, setUpBots, tile } from "./focus-fixtures";

// Fork only: "Goals" in a bot's chat menu (Nat, 5 Dec 2026; docs/plans/focus-board.md, "Phone
// badge and goal sheet"). It follows the Focus rule: the sheet on that bot below 768 px or with the
// minimized rail, else /app/focus?bot=<id>.

const focusSheet = (page: Page) => page.getByRole("dialog", { name: "Focus" });
const goalsItem = (page: Page, botId: string) =>
  page.locator(`[data-fork-goals-menu-item="${botId}"]`);

async function expectSheetOn(page: Page, botId: string) {
  const sheet = focusSheet(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(`[data-focus-bot-chip="${botId}"]`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(sheet.locator("[data-goal-row]")).toHaveCount(1);
  await expect(sheet.locator("[data-goal-row]")).toHaveAttribute(
    "data-goal-row",
    "Fix the flaky import test",
  );
  await expect(sheet.locator("[data-focus-open-board]")).toHaveAttribute(
    "href",
    `/app/focus?bot=${botId}`,
  );
}

/** What `longPress` leaves on `window` for the test to read. */
type LongPressProbe = { releaseCancelled?: boolean; menuOpened?: Promise<void> };

/**
 * Press and hold, as a finger does: the menu opens after Base UI's 500 ms long press, and the
 * finger lifts as soon as it has.
 *
 * The release is timed in the page, not by polling the menu from the test: a poll notices the
 * menu some unknown time later, and a hold that runs on that long reaches Chromium's own
 * long-press gesture (a contextmenu, or a touch drag of the draggable tile), after which the
 * release is no longer the plain touchend the tap guard cancels. Waiting on the trigger's
 * `data-popup-open` (what the guard itself reads) makes every hold the same length.
 */
async function longPress(page: Page, target: Locator) {
  const { x, y, width, height } = await box(target);
  const point = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  await target.evaluate((trigger) => {
    const probe = window as unknown as LongPressProbe;
    delete probe.releaseCancelled;
    probe.menuOpened = new Promise<void>((resolve, reject) => {
      const giveUp = setTimeout(() => {
        observer.disconnect();
        reject(new Error("longPress: the menu did not open within 10 s of the press"));
      }, 10_000);
      const observer = new MutationObserver(() => {
        if (!trigger.hasAttribute("data-popup-open")) return;
        clearTimeout(giveUp);
        observer.disconnect();
        resolve();
      });
      observer.observe(trigger, { attributes: true, attributeFilter: ["data-popup-open"] });
    });
    // Whether the page cancelled the release: a cancelled touchend gets no click after it.
    document.addEventListener(
      "touchend",
      (event) => {
        probe.releaseCancelled = event.defaultPrevented;
      },
      { once: true },
    );
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.evaluate(() => (window as unknown as LongPressProbe).menuOpened);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await expect(page.getByRole("menu")).toBeVisible();
  // T-3242: the release of a press and hold is not also a tap on the bot.
  await expect
    .poll(() => page.evaluate(() => (window as unknown as LongPressProbe).releaseCancelled))
    .toBe(true);
}

/** The phone drawer open on the minimized rail, on the chief's chat. */
async function openPhoneRail(page: Page, label: string) {
  const bots = await setUpBots(page, label);
  await mockGoals(page, bots);
  await page.goto(`/app/${bots.chief}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");
  const research = tile(page, bots.research);
  // The goals summary has landed: the menu will have its Goals item, and the badge that comes
  // with it will not re-render the tile under the finger mid-press.
  await expect(badge(page, bots.research)).toHaveAttribute("data-goal-badge", "stalled");
  await settle(research);
  return { bots, research };
}

test.describe("on a phone with the rail on", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "touch events need Chromium");
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("press and hold a bot, then Goals opens the Focus sheet on that bot", async ({
    page,
  }, testInfo) => {
    const { bots, research } = await openPhoneRail(page, "menu-phone");
    await longPress(page, research);
    await expect(goalsItem(page, bots.research)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
    await captureScreenshot(page, testInfo, "fork-focus-goals-menu-phone");
    await goalsItem(page, bots.research).tap();

    await expectSheetOn(page, bots.research);
    await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
    await captureScreenshot(page, testInfo, "fork-focus-goals-menu-phone-sheet");
  });

  // T-3242: releasing a press and hold is not also a tap on the bot.
  test("releasing a press and hold leaves the menu open on the current chat", async ({ page }) => {
    const { bots, research } = await openPhoneRail(page, "menu-phone-release");
    await longPress(page, research);
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(goalsItem(page, bots.research)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
  });

  test("a short tap on a bot still opens its chat", async ({ page }) => {
    const { bots, research } = await openPhoneRail(page, "menu-phone-tap");
    await research.tap();
    await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});

test.describe("at 1280x900", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("with the rail on, right-click a bot, then Goals opens the Focus sheet on that bot", async ({
    page,
  }, testInfo) => {
    const bots = await setUpBots(page, "menu-wide-rail");
    await mockGoals(page, bots);
    await page.goto(`/app/${bots.chief}`);
    await page.getByTestId("minimize-bots-sidebar").click();
    await expect(page.getByTestId("bots-sidebar")).toHaveCSS("width", "72px");

    await tile(page, bots.research).click({ button: "right" });
    const item = goalsItem(page, bots.research);
    await expect(item).toBeVisible();
    // The bot's worst status and count sit beside the label.
    const status = item.locator("[data-fork-goals-menu-status]");
    await expect(status).toHaveAttribute("data-fork-goals-menu-status", "stalled");
    await expect(status).toHaveText("Stalled1");
    await captureScreenshot(page, testInfo, "fork-focus-goals-menu-wide");
    await item.click();

    await expectSheetOn(page, bots.research);
    await expect(page).toHaveURL(new RegExp(`/app/${bots.chief}$`));
  });

  test("with the rail off, right-click a bot, then Goals opens the board on that bot", async ({
    page,
  }) => {
    const bots = await setUpBots(page, "menu-wide-full");
    await mockGoals(page, bots);
    await page.goto(`/app/${bots.chief}`);
    await expect(page.getByTestId("minimize-bots-sidebar")).toBeVisible();

    await tile(page, bots.research).click({ button: "right" });
    await goalsItem(page, bots.research).click();

    await expect(page).toHaveURL(new RegExp(`/app/focus\\?bot=${bots.research}$`));
    await expect(page.getByRole("heading", { name: "Focus", exact: true })).toBeVisible();
    await expect(focusSheet(page)).toHaveCount(0);
  });
});
