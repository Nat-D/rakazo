// @vitest-environment jsdom

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@rakazo/ui-web";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forkLongPressTapGuard } from "./fork-long-press-tap-guard";

// Fork only: a press and hold that opened a chat's menu is not also a tap (T-3242).

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const openChat = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  openChat.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <ContextMenu>
        <ContextMenuTrigger
          {...forkLongPressTapGuard}
          render={<button type="button" />}
          onClick={openChat}
        >
          Research
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Goals</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const trigger = () => host.querySelector("button")!;
const menuOpen = () => document.querySelector('[role="menu"]') !== null;

function touch(type: "touchstart" | "touchend", fingers: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { clientX: 10, clientY: 10, identifier: 0, target: trigger() };
  Object.defineProperty(event, "touches", { value: Array(fingers).fill(point) });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  act(() => trigger().dispatchEvent(event));
  return event;
}

/** A finger held for `ms`, then lifted; the browser clicks unless the release was cancelled. */
function press(ms: number) {
  touch("touchstart", 1);
  act(() => vi.advanceTimersByTime(ms));
  const release = touch("touchend", 0);
  if (!release.defaultPrevented) act(() => trigger().click());
  return release;
}

it("lets a short tap open the chat", () => {
  const release = press(100);
  expect(release.defaultPrevented).toBe(false);
  expect(openChat).toHaveBeenCalledTimes(1);
  expect(menuOpen()).toBe(false);
});

it("cancels the release of a press and hold, leaving the menu open and the chat closed", () => {
  const release = press(600);
  expect(release.defaultPrevented).toBe(true);
  expect(openChat).not.toHaveBeenCalled();
  expect(menuOpen()).toBe(true);
});

it("swallows a click that follows a press and hold anyway", () => {
  press(600);
  act(() => trigger().click());
  expect(openChat).not.toHaveBeenCalled();
  // Only that one click: the next tap opens the chat.
  act(() => trigger().click());
  expect(openChat).toHaveBeenCalledTimes(1);
});
