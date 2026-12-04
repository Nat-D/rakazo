import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

// Fork only: the phone rail (docs/plans/phone-bots-rail.md).
test.skip(({ browserName }) => browserName !== "chromium", "isMobile and CDP need Chromium");
test.use({ hasTouch: true, isMobile: true });

const LONG_NAME = "Quarterly research assistant for the northern region accounts";
const THAI_NAME = "ผู้ช่วยวิจัยภาษาไทย";

type Bots = { chief: string; research: string; short: string; long: string; thai: string };

async function prepareOnboarding(page: Page) {
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    await route.fulfill({ response, json: { json: { ...body.json, needsModel: false } } });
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

/**
 * Pads the group's thread so its transcript scrolls, plus a computer card from `botId` when asked.
 * A group because a bot chat opened by URL paints from the bootstrap's thread, not threads/get.
 */
async function padGroupThread(page: Page, groupId: string, botId: string, computerCard: boolean) {
  await page.route("**/rpc/threads/get", async (route) => {
    if (!(route.request().postData() ?? "").includes(groupId)) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const parsed = (await response.json()) as {
      json?: { threadId: string; cursor: number; messages?: Array<{ id?: string }> };
    };
    const snap = parsed.json;
    if (!snap) {
      await route.fulfill({ response });
      return;
    }
    const base = Math.max(Number(snap.cursor ?? 0), 0);
    const filler = Array.from({ length: 30 }, (_, index) => ({
      id: `msg-rail-filler-${index}`,
      threadId: snap.threadId,
      seq: base + index + 1,
      role: "bot",
      botId,
      blocks: [{ kind: "text", text: `Filler message ${index + 1} so the transcript scrolls.` }],
      createdAt: new Date().toISOString(),
    }));
    const card = computerCard
      ? [
          {
            id: "msg-rail-computer",
            threadId: snap.threadId,
            seq: base + filler.length + 1,
            role: "bot",
            botId,
            blocks: [{ kind: "computer", state: "Needs you", text: "Sign in to continue." }],
            createdAt: new Date().toISOString(),
          },
        ]
      : [];
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: { ...snap, messages: [...(snap.messages ?? []), ...filler, ...card] },
      }),
    });
  });
}

async function mockComputer(page: Page, botId: string) {
  const status = {
    botId,
    mode: "team",
    kind: "fake",
    state: "running",
    controlHolder: "user",
    controlBotId: botId,
    takeoverRequested: true,
    screenAvailable: true,
    screenWidth: 1024,
    screenHeight: 768,
    homeRevision: null,
    busyBotName: null,
    canUpdate: false,
  };
  const fulfill = (route: Route, json: unknown) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) });
  await page.route("**/rpc/computer/boot", (route) => fulfill(route, status));
  await page.route("**/rpc/computer/status", (route) => fulfill(route, status));
  await page.route("**/rpc/computer/takeover", (route) =>
    fulfill(route, {
      leaseId: "lease-rail",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  await page.route("**/rpc/computer/screenUrl", (route) => fulfill(route, { url: null }));
  await page.route("**/rpc/computer/heartbeat", (route) => fulfill(route, { ok: true }));
}

/** `inGroup` opens the padded group chat; otherwise Chief's chat. */
async function setUp(
  page: Page,
  label: string,
  { computerCard = false, inGroup = false } = {},
): Promise<Bots> {
  await prepareOnboarding(page);
  await signup(page, `phone-rail-${label}-${Date.now()}@rakazo.test`, "password12", "Rail Test");
  await completeOnboarding(page);
  const chief = activeBotId(page);
  const create = async (name: string) =>
    (
      await rpc<{ id: string }>(page, "bots/create", {
        name,
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "team",
      })
    ).id;
  const research = await create("Research");
  const short = await create("A");
  const long = await create(LONG_NAME);
  const thai = await create(THAI_NAME);
  const group = (
    await rpc<{ id: string }>(page, "groups/create", { name: "Rail team", botIds: [chief, short] })
  ).id;
  const bots = { chief, research, short, long, thai };
  await rpc(page, "threads/markUnread", { botId: bots.research });
  await padGroupThread(page, group, chief, computerCard);
  if (computerCard) await mockComputer(page, chief);
  await page.goto(inGroup ? `/app/g/${group}` : `/app/${chief}`);
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  return bots;
}

function tile(page: Page, botId: string) {
  return page.locator(`[data-roster-bot-id="${botId}"]`);
}

async function box(locator: Locator) {
  const measured = await locator.boundingBox();
  if (!measured) throw new Error("no box");
  return measured;
}

type Rect = { x: number; y: number; width: number; height: number };

/**
 * The boxes of `locator` and of its first descendant matching each of `parts`, once none of them
 * moves across two animation frames, so a running transition or a late reflow is not measured.
 */
async function settledBoxes<const Parts extends readonly string[]>(
  locator: Locator,
  parts: Parts,
): Promise<[Rect, ...{ [Index in keyof Parts]: Rect }]> {
  const settled: { rects: Rect[] | null } = { rects: null };
  await expect
    .poll(async () => {
      const [first, second] = await locator.evaluate(
        async (node, parts) => {
          const read = () =>
            [node, ...parts.map((selector) => node.querySelector(selector))].map((element) => {
              if (!element) throw new Error("missing part");
              const { x, y, width, height } = element.getBoundingClientRect();
              return { x, y, width, height };
            });
          const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          const before = read();
          await frame();
          await frame();
          return [before, read()];
        },
        [...parts],
      );
      settled.rects = JSON.stringify(first) === JSON.stringify(second) ? second : null;
      return settled.rects !== null;
    })
    .toBe(true);
  if (settled.rects?.length !== parts.length + 1) throw new Error("not settled");
  return settled.rects as [Rect, ...{ [Index in keyof Parts]: Rect }];
}

async function settledBox(locator: Locator): Promise<Rect> {
  const [measured] = await settledBoxes(locator, []);
  return measured;
}

async function centre(locator: Locator) {
  const measured = await box(locator);
  return { x: measured.x + measured.width / 2, y: measured.y + measured.height / 2 };
}

/** Check 1: "Minimize bots" in the drawer leaves the 72 px rail beside the chat. */
async function turnOnRail(page: Page) {
  const sidebar = page.getByTestId("bots-sidebar");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByTestId("minimize-bots-sidebar").click();
  await expect(page.getByRole("button", { name: "Close navigation" })).toHaveCount(0);
  await expect(sidebar).toHaveCSS("width", "72px");
  await expect(sidebar).toBeVisible();
  await expect(sidebar).not.toHaveAttribute("inert", /.*/);
  await expect(page.getByTestId("restore-bots-sidebar")).toBeVisible();
  const main = await box(page.locator('[data-space-switch="main"]'));
  expect(main.x).toBeGreaterThanOrEqual(72);
}

/** The tile's vertical centre once the roster is still, checked to hit that tile at `x`. */
async function tileYAt(page: Page, botId: string, x: number) {
  const measured = await settledBox(tile(page, botId));
  const y = Math.round(measured.y + measured.height / 2);
  expect(
    await page.evaluate(
      ({ x, y }) =>
        document
          .elementFromPoint(x, y)
          ?.closest("[data-roster-bot-id]")
          ?.getAttribute("data-roster-bot-id") ?? null,
      { x, y },
    ),
  ).toBe(botId);
  return y;
}

/** A one-finger vertical drag through the browser's real touch input, not synthetic DOM events. */
async function touchDrag(page: Page, x: number, fromY: number, toY: number) {
  const cdp = await page.context().newCDPSession(page);
  const steps = 12;
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y: fromY, id: 1 }],
  });
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: fromY + ((toY - fromY) * step) / steps, id: 1 }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

/**
 * Waits until `scroller` has kept the same scrollTop for half a second. A tap during a touch fling
 * only stops the fling and is not delivered as a click.
 */
async function scrollSettled(scroller: Locator) {
  let last = Number.NaN;
  let still = 0;
  await expect
    .poll(
      async () => {
        const top = await scroller.evaluate((node) => node.scrollTop);
        still = top === last ? still + 1 : 0;
        last = top;
        return still;
      },
      { intervals: [100], timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(5);
}

/** What `elementFromPoint` hits at a point lies inside `selector`. */
function hitsInside(page: Page, point: { x: number; y: number }, selector: string) {
  return page.evaluate(
    ({ x, y, selector }) => Boolean(document.elementFromPoint(x, y)?.closest(selector)),
    { ...point, selector },
  );
}

async function swipe(page: Page, start: [number, number], end: [number, number]) {
  await page.getByTestId("shell-root").evaluate(
    (shell, { start, end }) => {
      function touch([clientX, clientY]: [number, number]) {
        return new Touch({ clientX, clientY, identifier: 1, target: shell });
      }
      const first = touch(start);
      shell.dispatchEvent(
        new TouchEvent("touchstart", {
          bubbles: true,
          cancelable: true,
          changedTouches: [first],
          touches: [first],
        }),
      );
      const last = touch(end);
      shell.dispatchEvent(
        new TouchEvent("touchend", {
          bubbles: true,
          cancelable: true,
          changedTouches: [last],
          touches: [],
        }),
      );
    },
    { start, end },
  );
}

const RAIL_VIEWPORTS = [
  { width: 344, height: 882 },
  { width: 390, height: 844 },
  { width: 412, height: 915 },
  // The unfolded inner screen, until it is measured on the phone.
  { width: 690, height: 829 },
];

for (const viewport of RAIL_VIEWPORTS) {
  test.describe(`phone rail at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("the rail shows named avatars and keeps the drawer, chat and edge swipe working", async ({
      page,
    }, testInfo) => {
      const bots = await setUp(page, String(viewport.width), { inGroup: true });
      const sidebar = page.getByTestId("bots-sidebar");
      const closeNavigation = page.getByRole("button", { name: "Close navigation" });
      await turnOnRail(page);

      // 9. One label under each avatar, inside its tile.
      for (const [id, name] of [
        [bots.research, "Research"],
        [bots.short, "A"],
        [bots.long, LONG_NAME],
        [bots.thai, THAI_NAME],
      ] as const) {
        const row = tile(page, id);
        const label = row.locator("[data-rail-label]");
        await expect(label).toHaveCount(1);
        await expect(label).toBeVisible();
        await expect(label).toHaveText(name);
        const [rowBox, avatarBox, labelBox] = await settledBoxes(row, [
          ":scope > span",
          "[data-rail-label]",
        ]);
        expect(labelBox.y).toBeGreaterThanOrEqual(avatarBox.y + avatarBox.height - 0.5);
        expect(labelBox.x).toBeGreaterThanOrEqual(rowBox.x - 0.5);
        expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
      }

      // 10. The long name ends in an ellipsis without widening the rail.
      await expect(sidebar).toHaveCSS("width", "72px");
      const longRow = tile(page, bots.long);
      const longLabel = longRow.locator("[data-rail-label]");
      expect(await longLabel.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      await expect(longLabel).toHaveCSS("text-overflow", "ellipsis");
      await expect(longLabel).toHaveCSS("white-space", "nowrap");
      const [longBox, longLabelBox] = await settledBoxes(longRow, ["[data-rail-label]"]);
      expect(longLabelBox.x).toBeGreaterThanOrEqual(longBox.x - 0.5);
      expect(longLabelBox.x + longLabelBox.width).toBeLessThanOrEqual(
        longBox.x + longBox.width + 0.5,
      );
      const content = await sidebar.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const start = rect.left + node.clientLeft;
        return { start, end: start + node.clientWidth };
      });
      expect(longBox.x).toBeGreaterThanOrEqual(content.start - 0.5);
      expect(longBox.x + longBox.width).toBeLessThanOrEqual(content.end + 0.5);
      expect(longBox.height).toBeCloseTo((await settledBox(tile(page, bots.short))).height, 0);

      // 11. The full name stays in the accessible name and the title.
      await expect(longRow).toHaveAccessibleName(LONG_NAME);
      await expect(longRow).toHaveAttribute("title", LONG_NAME);
      const research = tile(page, bots.research);
      await expect(research).toHaveAccessibleDescription(/unread/);

      // 12. The unread dot clears the label.
      const [, dot, researchLabel] = await settledBoxes(research, [
        "[data-roster-unread-dot]",
        "[data-rail-label]",
      ]);
      const overlaps =
        dot.x < researchLabel.x + researchLabel.width &&
        researchLabel.x < dot.x + dot.width &&
        dot.y < researchLabel.y + researchLabel.height &&
        researchLabel.y < dot.y + dot.height;
      expect(overlaps).toBe(false);

      // 13. Thai marks above and below the line are not clipped.
      await expect(tile(page, bots.thai).locator("[data-rail-label]")).toHaveCSS(
        "overflow-y",
        "visible",
      );
      await expect(sidebar).toHaveCSS("width", "72px");
      await captureScreenshot(page, testInfo, `phone-rail-thai-label-${viewport.width}`);

      // 3. Create and the account menu open from the rail.
      await page.getByTestId("create-menu-trigger").click();
      await expect(page.getByTestId("create-new-bot")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("create-new-bot")).toHaveCount(0);
      await page.getByTestId("user-menu-trigger").click();
      await expect(page.getByTestId("account-menu-header")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("account-menu-header")).toBeHidden();

      // 4. The drawer opens over the rail and Escape returns to it.
      await expect(page.getByTestId("mobile-sidebar-swipe-edge")).toHaveCount(0);
      await page.getByRole("button", { name: "Open navigation" }).click();
      await expect(closeNavigation).toBeVisible();
      await expect(sidebar.getByTestId("sidebar-search-trigger")).toBeVisible();
      await expect(sidebar).not.toHaveCSS("width", "72px");
      await page.keyboard.press("Escape");
      await expect(closeNavigation).toHaveCount(0);
      await expect(sidebar).toHaveCSS("width", "72px");
      await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();

      // An edge swipe that starts on a rail tile opens the drawer.
      await expect(tile(page, bots.short).locator("[data-rail-label]")).toBeVisible();
      const swipeY = await tileYAt(page, bots.short, 16);
      await swipe(page, [16, swipeY], [92, swipeY + 6]);
      await expect(closeNavigation).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(closeNavigation).toHaveCount(0);
      await expect(sidebar).toHaveCSS("width", "72px");

      // A vertical drag just right of the rail scrolls the transcript.
      const transcript = page.getByTestId("transcript");
      await expect(
        transcript.getByText("Filler message 30 so the transcript scrolls."),
      ).toBeVisible();
      await expect
        .poll(() => transcript.evaluate((node) => node.scrollHeight - node.clientHeight))
        .toBeGreaterThan(300);
      // Start from the end so the upward drag below has room to move.
      await transcript.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await expect
        .poll(() =>
          transcript.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
        )
        .toBeLessThanOrEqual(1);
      for (const y of [300, 420, 600]) {
        expect(await hitsInside(page, { x: 80, y }, '[data-testid="transcript"]')).toBe(true);
        expect(await hitsInside(page, { x: 80, y }, '[data-testid="bots-sidebar"]')).toBe(false);
      }
      const before = await transcript.evaluate((node) => node.scrollTop);
      // The finger moves down, so the transcript scrolls back from its end.
      await touchDrag(page, 80, 300, 600);
      await expect
        .poll(() => transcript.evaluate((node) => node.scrollTop))
        .toBeLessThan(before - 100);
      await expect(closeNavigation).toHaveCount(0);
      await scrollSettled(transcript);

      // A tap on a tile at the edge opens that chat, not the drawer.
      await page.touchscreen.tap(16, await tileYAt(page, bots.short, 16));
      await expect(page).toHaveURL(new RegExp(`/app/${bots.short}$`));
      await expect(closeNavigation).toHaveCount(0);

      // 2. A tap on a tile opens its chat and the rail stays.
      await research.tap();
      await expect(page).toHaveURL(new RegExp(`/app/${bots.research}$`));
      await expect(research).toHaveAttribute("aria-current", "page");
      await expect(sidebar).toHaveCSS("width", "72px");
      await expect(closeNavigation).toHaveCount(0);

      // 5. Nothing scrolls sideways and the composer fits.
      const composer = page.getByRole("combobox", { name: /Message/ });
      await composer.fill("A message that is long enough to wrap in the narrow chat column.");
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect(send).toBeVisible();
      for (const control of [composer, send]) {
        const controlBox = await settledBox(control);
        expect(controlBox.x).toBeGreaterThanOrEqual(0);
        expect(controlBox.x + controlBox.width).toBeLessThanOrEqual(viewport.width);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await captureScreenshot(page, testInfo, `phone-rail-chat-${viewport.width}`);
      await composer.fill("");

      // 6. The rail survives a reload; "Show bots" turns it off and opens the drawer.
      await page.reload();
      await expect(sidebar).toHaveCSS("width", "72px");
      await page.getByTestId("restore-bots-sidebar").click();
      await expect(closeNavigation).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(closeNavigation).toHaveCount(0);
      await expect(sidebar).toHaveAttribute("inert", /.*/);
      await expect(page.getByTestId("mobile-sidebar-swipe-edge")).toHaveCount(1);
      await expect
        .poll(async () => {
          const closed = await box(sidebar);
          return closed.x + closed.width;
        })
        .toBeLessThanOrEqual(0.5);
    });
  });
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 412, height: 915 },
]) {
  test.describe(`phone rail layering at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("a right panel paints over the rail and makes it inert", async ({ page }, testInfo) => {
      const bots = await setUp(page, `panel-${viewport.width}`);
      const sidebar = page.getByTestId("bots-sidebar");
      await turnOnRail(page);
      const tileY = await tileYAt(page, bots.short, 18);

      // 15. The panel's leading controls are hit, not the rail.
      await openBotPanel(page);
      const panel = page.getByTestId("bot-settings");
      const closePanel = panel.getByRole("button", { name: "Close panel" }).first();
      const closeCentre = await centre(closePanel);
      expect(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.ariaLabel,
          closeCentre,
        ),
      ).toBe("Close panel");
      await expect(sidebar).toHaveAttribute("inert", /.*/);
      await expect(sidebar).toHaveAttribute("aria-hidden", "true");
      const url = page.url();
      if (viewport.width >= 412) {
        // About 28 px of rail stay visible beside the panel; they do nothing.
        await page.touchscreen.tap(18, tileY);
        await expect(page).toHaveURL(url);
      }
      await captureScreenshot(page, testInfo, `phone-rail-panel-open-${viewport.width}`);

      // A sub-view's leading Back control.
      await page.getByTestId("routine-create-button").click();
      const back = page.getByRole("button", { name: "Back", exact: true });
      await expect(back).toBeVisible();
      expect(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.ariaLabel,
          await centre(back),
        ),
      ).toBe("Back");
      await back.click();

      await panel.getByRole("button", { name: "Close panel" }).first().click();
      await expect(panel).toHaveCount(0);
      await expect(sidebar).not.toHaveAttribute("inert", /.*/);
      await page.touchscreen.tap(36, await tileYAt(page, bots.short, 36));
      await expect(page).toHaveURL(new RegExp(`/app/${bots.short}$`));
    });

    test("the computer overlay paints over the rail and makes it inert", async ({
      page,
    }, testInfo) => {
      await setUp(page, `computer-${viewport.width}`, { computerCard: true, inGroup: true });
      const sidebar = page.getByTestId("bots-sidebar");
      await turnOnRail(page);

      // 16. The overlay covers the rail.
      await page.getByTestId("computer-card").getByTestId("computer-card-open").click();
      await expect(page.getByTestId("computer-viewport")).toBeVisible();
      const close = page.locator("[data-computer-close]");
      expect(
        await page.evaluate(
          ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("[data-computer-close]")),
          await centre(close),
        ),
      ).toBe(true);
      expect(await hitsInside(page, { x: 36, y: 420 }, '[data-testid="computer-viewport"]')).toBe(
        true,
      );
      await expect(sidebar).toHaveAttribute("inert", /.*/);
      await captureScreenshot(page, testInfo, `phone-rail-computer-open-${viewport.width}`);
      await close.click();
      await expect(page.getByTestId("computer-viewport")).toHaveCount(0);
      await expect(sidebar).not.toHaveAttribute("inert", /.*/);
    });
  });
}

test.describe("phone rail below its minimum width", () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test("stays drawer-only with the preference set", async ({ page }) => {
    // 7. Turn the rail on where it is allowed, then narrow the window below the minimum.
    await page.setViewportSize({ width: 390, height: 844 });
    await setUp(page, "narrow");
    await turnOnRail(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.reload();
    const sidebar = page.getByTestId("bots-sidebar");
    await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
    await expect(sidebar).toHaveAttribute("inert", /.*/);
    await expect(page.getByTestId("mobile-sidebar-swipe-edge")).toHaveCount(1);
    await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(sidebar.getByTestId("sidebar-search-trigger")).toBeVisible();
    await expect(page.getByTestId("minimize-bots-sidebar")).toBeHidden();
  });
});

test.describe("phone rail content at the narrowest chat width", () => {
  test.use({ viewport: { width: 272, height: 882 } });

  test("cards in the 272 px chat do not scroll sideways", async ({ page }) => {
    // 8. 272 px is the chat beside the rail on a 344 px cover screen.
    await page.goto("/e2e/fixtures/gallery.html?embed&scenario=secrets");
    const transcript = page.getByTestId("transcript");
    const cards = page.getByTestId("secret-ask-card");
    await expect(cards.first()).toBeVisible();
    await cards.nth(1).scrollIntoViewIfNeeded();
    await expect(cards.nth(1)).toBeVisible();
    await expect.poll(() => transcript.evaluate((node) => node.scrollLeft)).toBe(0);
  });
});

/** Signs up on a 768 px or wider screen, adds the named bots and minimizes the sidebar. */
async function setUpDesktopRail(page: Page, label: string, extra: string[] = []) {
  await prepareOnboarding(page);
  await signup(page, `phone-rail-${label}-${Date.now()}@rakazo.test`, "password12", "Rail Test");
  await completeOnboarding(page);
  const create = async (name: string) =>
    (
      await rpc<{ id: string }>(page, "bots/create", {
        name,
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "team",
      })
    ).id;
  const research = await create("Research");
  const short = await create("A");
  const long = await create(LONG_NAME);
  const thai = await create(THAI_NAME);
  for (const name of extra) await create(name);
  await rpc(page, "threads/markUnread", { botId: research });
  await page.reload();
  await page.getByTestId("minimize-bots-sidebar").click();
  const sidebar = page.getByTestId("bots-sidebar");
  await expect(sidebar).toHaveCSS("width", "72px");
  await expect(page.getByTestId("restore-bots-sidebar")).toBeVisible();
  return { research, short, long, thai };
}

/** The roster's scroll area: the nearest ancestor of a tile that scrolls vertically. */
async function rosterScroller(page: Page, botId: string) {
  const handle = await tile(page, botId).evaluateHandle((node) => {
    let element = node.parentElement;
    while (element && getComputedStyle(element).overflowY !== "auto") {
      element = element.parentElement;
    }
    if (!element) throw new Error("no scroll area");
    return element;
  });
  const element = handle.asElement();
  if (!element) throw new Error("no scroll area");
  return element;
}

// 14. D4(b): the 768 px and wider mini rail names its avatars like the phone rail, everywhere.
for (const surface of [
  { name: "desktop", viewport: { width: 1400, height: 900 }, touch: false },
  // The unfolded phone in landscape gets the desktop layout.
  { name: "unfolded landscape", viewport: { width: 829, height: 690 }, touch: true },
]) {
  test.describe(`desktop mini rail on ${surface.name}`, () => {
    test.use({ viewport: surface.viewport, hasTouch: surface.touch, isMobile: surface.touch });

    test("names its avatars like the phone rail", async ({ page }, testInfo) => {
      const bots = await setUpDesktopRail(page, `wide-${surface.viewport.width}`);
      const sidebar = page.getByTestId("bots-sidebar");
      await expect(page.getByRole("button", { name: "Open navigation" })).toHaveCount(0);

      // Check 9 at this width: one label under each avatar, inside its tile.
      for (const [id, name] of [
        [bots.research, "Research"],
        [bots.short, "A"],
        [bots.long, LONG_NAME],
        [bots.thai, THAI_NAME],
      ] as const) {
        const row = tile(page, id);
        const label = row.locator("[data-rail-label]");
        await expect(label).toHaveCount(1);
        await expect(label).toBeVisible();
        await expect(label).toHaveText(name);
        const [rowBox, avatarBox, labelBox] = await settledBoxes(row, [
          ":scope > span",
          "[data-rail-label]",
        ]);
        expect(labelBox.y).toBeGreaterThanOrEqual(avatarBox.y + avatarBox.height - 0.5);
        expect(labelBox.x).toBeGreaterThanOrEqual(rowBox.x - 0.5);
        expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
      }

      // D5(a): one line with an ellipsis, inside the 72 px rail, every tile the same height.
      const longRow = tile(page, bots.long);
      const longLabel = longRow.locator("[data-rail-label]");
      expect(await longLabel.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      await expect(longLabel).toHaveCSS("text-overflow", "ellipsis");
      await expect(longLabel).toHaveCSS("white-space", "nowrap");
      await expect(sidebar).toHaveCSS("width", "72px");
      const content = await sidebar.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const start = rect.left + node.clientLeft;
        return { start, end: start + node.clientWidth };
      });
      const longBox = await settledBox(longRow);
      expect(longBox.x).toBeGreaterThanOrEqual(content.start - 0.5);
      expect(longBox.x + longBox.width).toBeLessThanOrEqual(content.end + 0.5);
      expect(longBox.height).toBeCloseTo((await settledBox(tile(page, bots.short))).height, 0);
      await expect(tile(page, bots.thai).locator("[data-rail-label]")).toHaveCSS(
        "overflow-y",
        "visible",
      );

      // The full name stays in the accessible name; the tooltip, not a native title, shows it.
      await expect(longRow).toHaveAccessibleName(LONG_NAME);
      await expect(longRow).not.toHaveAttribute("title", /.*/);
      const research = tile(page, bots.research);
      await expect(research).toHaveAccessibleDescription(/unread/);

      // The unread dot clears the label.
      const [, dot, researchLabel] = await settledBoxes(research, [
        "[data-roster-unread-dot]",
        "[data-rail-label]",
      ]);
      const overlaps =
        dot.x < researchLabel.x + researchLabel.width &&
        researchLabel.x < dot.x + dot.width &&
        dot.y < researchLabel.y + researchLabel.height &&
        researchLabel.y < dot.y + dot.height;
      expect(overlaps).toBe(false);
      await captureScreenshot(page, testInfo, `desktop-rail-labels-${surface.viewport.width}`);

      // The header and footer actions still work beside the taller tiles.
      await page.getByTestId("create-menu-trigger").click();
      await expect(page.getByTestId("create-new-bot")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("create-new-bot")).toHaveCount(0);
      await page.getByTestId("user-menu-trigger").click();
      await expect(page.getByTestId("account-menu-header")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("account-menu-header")).toBeHidden();

      if (!surface.touch) {
        // The hover tooltip still shows the full name beside the tile.
        await page.mouse.move(700, 450);
        await longRow.hover();
        const tooltip = page
          .locator('[data-slot="tooltip-content"]')
          .filter({ hasText: LONG_NAME });
        await expect(tooltip).toBeVisible();
        await expect
          .poll(async () => {
            const label = await tooltip.boundingBox();
            const icon = await longRow.boundingBox();
            return label && icon ? label.x >= icon.x + icon.width : false;
          })
          .toBe(true);
        await captureScreenshot(page, testInfo, "desktop-rail-labels-tooltip");
      }

      await tile(page, bots.short).click();
      await expect(page).toHaveURL(new RegExp(`/app/${bots.short}$`));
      await expect(tile(page, bots.short)).toHaveAttribute("aria-current", "page");
      await page.getByTestId("restore-bots-sidebar").click();
      await expect(sidebar).not.toHaveCSS("width", "72px");
      await expect(sidebar.locator("[data-rail-label]")).toHaveCount(0);
    });
  });
}

test.describe("desktop mini rail with a long roster", () => {
  test.use({ viewport: { width: 1400, height: 700 }, hasTouch: false, isMobile: false });

  test("scrolls between its fixed header and footer and still reorders by drag", async ({
    page,
  }, testInfo) => {
    const extra = Array.from({ length: 10 }, (_, index) => `Helper ${index + 1}`);
    const bots = await setUpDesktopRail(page, "wide-long", extra);
    const sidebar = page.getByTestId("bots-sidebar");
    const rows = sidebar.locator("[data-roster-bot-id]");
    await expect(rows).toHaveCount(15);
    const scroller = await rosterScroller(page, bots.research);
    expect(await scroller.evaluate((node) => node.scrollHeight > node.clientHeight + 100)).toBe(
      true,
    );

    // Scrolled to its end, the last tile shows whole between the header and footer actions.
    await scroller.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    const last = rows.last();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(last.locator("[data-rail-label]")).toBeVisible();
    const lastBox = await settledBox(last);
    const createBox = await box(page.getByTestId("create-menu-trigger"));
    const userBox = await box(page.getByTestId("user-menu-trigger"));
    const scrollBox = await scroller.boundingBox();
    if (!scrollBox) throw new Error("no scroll area box");
    expect(createBox.y + createBox.height).toBeLessThanOrEqual(scrollBox.y + 0.5);
    expect(userBox.y).toBeGreaterThanOrEqual(scrollBox.y + scrollBox.height - 0.5);
    expect(userBox.y + userBox.height).toBeLessThanOrEqual(700 + 0.5);
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(userBox.y + 0.5);
    await expect(page.getByTestId("restore-bots-sidebar")).toBeInViewport();
    await captureScreenshot(page, testInfo, "desktop-rail-labels-long-roster");

    // Drag reordering still works on the labelled tiles.
    await scroller.evaluate((node) => {
      node.scrollTop = 0;
    });
    const order = () =>
      rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-roster-bot-id")));
    const before = await order();
    const shortIndex = before.indexOf(bots.short);
    const researchIndex = before.indexOf(bots.research);
    expect(shortIndex).toBeGreaterThan(researchIndex);
    const reorderSaved = page.waitForResponse(
      (response) => response.url().includes("/rpc/bots/reorder") && response.ok(),
    );
    await tile(page, bots.short).dragTo(tile(page, bots.research));
    await reorderSaved;
    await expect.poll(async () => (await order()).indexOf(bots.short)).toBe(researchIndex);
  });
});
