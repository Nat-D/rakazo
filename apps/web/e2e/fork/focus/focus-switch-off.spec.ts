import { expect, test } from "@playwright/test";
import { serverFocusEnabled, setUpBots } from "./focus-fixtures";

// Fork only: with FORK_FOCUS_BOARD unset the app is upstream's (docs/plans/focus-board.md, D16).
test("with the switch off there is no Focus button, badge, menu entry or route", async ({
  page,
}) => {
  const bots = await setUpBots(page, "off");
  test.skip(await serverFocusEnabled(page), "needs FORK_FOCUS_BOARD unset on the API");
  let listed = false;
  await page.route("**/rpc/goals/list", (route) => {
    listed = true;
    return route.continue();
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/app/${bots.chief}`);
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await expect(page.locator("[data-fork-focus-button]")).toHaveCount(0);
  await expect(page.locator("[data-goal-badge]")).toHaveCount(0);
  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByTestId("restore-bots-sidebar")).toBeVisible();
  await expect(page.locator("[data-fork-focus-button]")).toHaveCount(0);

  // Phones get the same header button as desktop when the switch is on (rail on or off), so
  // check there is none at phone width either.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("[data-fork-focus-button]")).toHaveCount(0);
  await page.getByTestId("user-menu-trigger").click();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.locator("[data-fork-focus-menu-item]")).toHaveCount(0);

  // The path falls through to upstream's routes: the shell, not the board.
  await page.goto("/app/focus");
  await expect(
    page
      .getByTestId("bots-sidebar")
      .or(page.getByRole("button", { name: "Open navigation" }))
      .first(),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Focus", exact: true })).toHaveCount(0);
  expect(listed).toBe(false);
});
