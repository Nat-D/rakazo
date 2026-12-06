import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";

// Fork only: press and hold a roster tile the way a finger does, for the Focus specs.

/** Base UI's `ContextMenu.Trigger` opens its menu this long after a one-finger touchstart. */
const LONG_PRESS_MS = 500;
/** Slack after that for a loaded machine, counted in the page from the touchstart it received. */
const OPEN_GRACE_MS = 4_500;
/** How long the tile may take to be pressable: attached, still, and the topmost element. */
const READY_MS = 10_000;

/** What the page saw of one press. */
type PressReport = {
  opened: boolean;
  /** A touchstart reached the page at all. */
  touched: boolean;
  /** It hit the tile's trigger (or something inside it), not another element. */
  landed: boolean;
  /** The pressed trigger was gone, or replaced by a new node, before the menu opened. */
  replaced: boolean;
  /** The browser itself cancelled the touch (touchcancel) before the menu opened. */
  browserCancelled: boolean;
  /** What the touchstart hit, for the failure message. */
  hit: string | null;
  /** Milliseconds from the touchstart to the open, or to giving up. */
  ms: number | null;
  events: string[];
};

/** The in-page side of one press, on `window`. */
type PressProbe = {
  report: PressReport;
  done: Promise<PressReport>;
  /** Whether the page cancelled the finger's release (a cancelled touchend gets no click). */
  releaseCancelled?: boolean;
};

const releaseCancelled = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __forkPress: PressProbe }).__forkPress.releaseCancelled,
  );

/**
 * Waits until the trigger can be pressed, then arms the probe for one press and returns where to
 * put the finger. Ready means: the trigger is attached, its box has not moved for two frames, the
 * element at its centre belongs to it (nothing covers it, no layout shift is pending), and no menu
 * or popup is open, so a `data-popup-open` that appears afterwards is this press's doing.
 */
async function armPress(page: Page, selector: string) {
  return page.evaluate(
    async ({ selector, longPressMs, graceMs, readyMs }) => {
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const deadline = performance.now() + readyMs;
      let previous = "";
      let still = 0;
      let reason = "never checked";
      let trigger: Element | null = null;
      let point = { x: 0, y: 0 };
      for (;;) {
        trigger = document.querySelector(selector);
        if (!trigger) reason = "the trigger is not in the page";
        else {
          const rect = trigger.getBoundingClientRect();
          const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
          still = key === previous ? still + 1 : 0;
          previous = key;
          point = {
            x: Math.round(rect.x + rect.width / 2),
            y: Math.round(rect.y + rect.height / 2),
          };
          const hit = document.elementFromPoint(point.x, point.y);
          if (still < 2) reason = "the trigger is still moving";
          else if (hit?.closest(selector) !== trigger)
            reason = `the centre of the trigger is covered by ${hit?.outerHTML.slice(0, 120)}`;
          else if (trigger.hasAttribute("data-popup-open")) reason = "its popup is already open";
          else if (document.querySelector('[role="menu"]')) reason = "a menu is already open";
          else break;
        }
        if (performance.now() > deadline)
          throw new Error(`longPress: the trigger was not ready in ${readyMs} ms: ${reason}`);
        await nextFrame();
      }

      const pressed = trigger;
      const nameOf = (node: EventTarget | null) =>
        node instanceof Element
          ? `${node.tagName.toLowerCase()}${node === pressed ? " (the trigger)" : pressed.contains(node) ? " (in the trigger)" : ""}`
          : String(node);
      const started = performance.now();
      const report: PressReport = {
        opened: false,
        touched: false,
        landed: false,
        replaced: false,
        browserCancelled: false,
        hit: null,
        ms: null,
        events: [],
      };
      const log = (line: string) =>
        report.events.push(`${Math.round(performance.now() - started)}ms ${line}`);
      const probe = { report } as PressProbe;
      const controller = new AbortController();
      const options = { capture: true, signal: controller.signal };
      let touchedAt = 0;
      probe.done = new Promise<PressReport>((resolve) => {
        const finish = (opened: boolean) => {
          report.opened = opened;
          report.ms = report.touched ? Math.round(performance.now() - touchedAt) : null;
          report.replaced = !pressed.isConnected || document.querySelector(selector) !== pressed;
          observer.disconnect();
          clearTimeout(noTouch);
          clearTimeout(giveUp);
          // The release listener stays: it reports the touchend that follows an open.
          if (!opened) controller.abort();
          resolve(report);
        };
        // The open is read off whichever node is the trigger now, so a re-rendered row still counts.
        const observer = new MutationObserver(() => {
          const open = document.querySelector(`${selector}[data-popup-open]`);
          if (open) {
            log(`data-popup-open on ${nameOf(open)}`);
            finish(true);
          }
        });
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["data-popup-open"],
        });
        const noTouch = setTimeout(() => finish(false), readyMs);
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        document.addEventListener(
          "touchstart",
          (event) => {
            log(`touchstart on ${nameOf(event.target)}, ${event.touches.length} finger(s)`);
            if (report.touched) return;
            report.touched = true;
            touchedAt = performance.now();
            report.hit = nameOf(event.target);
            report.landed =
              event.target instanceof Element && event.target.closest(selector) === pressed;
            clearTimeout(noTouch);
            giveUp = setTimeout(() => finish(false), longPressMs + graceMs);
          },
          options,
        );
        for (const type of ["touchmove", "pointercancel", "contextmenu", "dragstart"])
          document.addEventListener(
            type,
            (event) => log(`${type} on ${nameOf(event.target)}`),
            options,
          );
        document.addEventListener(
          "touchcancel",
          () => {
            log("touchcancel");
            if (!report.opened) report.browserCancelled = true;
          },
          options,
        );
        document.addEventListener(
          "touchend",
          (event) => {
            probe.releaseCancelled = event.defaultPrevented;
            controller.abort();
          },
          // Bubbling, so it runs after the page's own handlers have had their say.
          { signal: controller.signal },
        );
      });
      (window as unknown as { __forkPress: PressProbe }).__forkPress = probe;
      return point;
    },
    { selector, longPressMs: LONG_PRESS_MS, graceMs: OPEN_GRACE_MS, readyMs: READY_MS },
  );
}

/**
 * Press and hold a trigger as a finger does: a CDP touchstart (what Base UI's long press listens
 * to), held until the trigger gets `data-popup-open`, then lifted at once. The hold is timed in the
 * page rather than by polling from the test, so every hold is the same length.
 *
 * Before pressing it waits for the trigger to be ready (see `armPress`). If the menu does not open,
 * the finger is taken away with a touchcancel (no tap, so no navigation) and the press is retried
 * once, but only when the page shows the gesture itself went wrong: the touch never arrived, hit
 * another element, the trigger was replaced under the finger, or the browser cancelled the touch.
 * A touch that reached the trigger, held still and uncancelled, without opening the menu is a
 * product bug, and fails with what the page saw. A retry is recorded as a test annotation.
 */
export async function longPress(page: Page, selector: string) {
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let attempt = 1; ; attempt++) {
      const point = await armPress(page, selector);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      const report = await page.evaluate(
        () => (window as unknown as { __forkPress: PressProbe }).__forkPress.done,
      );
      if (report.opened) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        break;
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      const gestureMissed =
        !report.touched || !report.landed || report.replaced || report.browserCancelled;
      const detail = JSON.stringify(report);
      if (attempt === 1 && gestureMissed) {
        test.info().annotations.push({ type: "longPress retry", description: detail });
        continue;
      }
      throw new Error(
        gestureMissed
          ? `longPress: the press missed the trigger twice: ${detail}`
          : `longPress: the touch reached the trigger and was held ${LONG_PRESS_MS + OPEN_GRACE_MS} ms, but the menu did not open: ${detail}`,
      );
    }
  } finally {
    await cdp.detach();
  }
  await expect(page.getByRole("menu")).toBeVisible();
  // T-3242: the release of a press and hold is not also a tap on the bot.
  await expect.poll(() => releaseCancelled(page)).toBe(true);
}
