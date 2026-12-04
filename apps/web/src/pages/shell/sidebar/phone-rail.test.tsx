// @vitest-environment jsdom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PHONE_RAIL_TRANSITION_MS,
  RailLabel,
  sidebarMini,
  useRailDrawerClosing,
} from "./phone-rail";

describe("sidebarMini", () => {
  const phone = { isMobile: true, phoneRailAllowed: true, drawerShown: false };

  it("is mini on a collapsed desktop sidebar", () => {
    expect(
      sidebarMini({
        collapsed: true,
        isMobile: false,
        phoneRailAllowed: false,
        drawerShown: false,
      }),
    ).toBe(true);
  });

  it("is mini in the phone rail with the drawer closed", () => {
    expect(sidebarMini({ ...phone, collapsed: true })).toBe(true);
  });

  it("shows the full roster in the drawer opened from the rail", () => {
    expect(sidebarMini({ ...phone, collapsed: true, drawerShown: true })).toBe(false);
  });

  it("is not mini on a phone below the rail's minimum width", () => {
    expect(sidebarMini({ ...phone, collapsed: true, phoneRailAllowed: false })).toBe(false);
  });

  it("is not mini on a phone that never turned the rail on", () => {
    expect(sidebarMini({ ...phone, collapsed: false })).toBe(false);
  });
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let mini = false;

function Harness({ drawerOpen }: { drawerOpen: boolean }) {
  const closing = useRailDrawerClosing(drawerOpen, true);
  mini = sidebarMini({
    collapsed: true,
    isMobile: true,
    phoneRailAllowed: true,
    drawerShown: drawerOpen || closing,
  });
  return null;
}

function mount(reducedMotion: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: reducedMotion,
    media: query,
  })) as unknown as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<Harness drawerOpen />));
  expect(mini).toBe(false);
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  Reflect.deleteProperty(window, "matchMedia");
  vi.useRealTimers();
});

it("keeps the full roster until the drawer has shrunk back to the rail", () => {
  vi.useFakeTimers();
  mount(false);

  act(() => root?.render(<Harness drawerOpen={false} />));
  expect(mini).toBe(false);
  act(() => vi.advanceTimersByTime(PHONE_RAIL_TRANSITION_MS - 1));
  expect(mini).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(mini).toBe(true);
});

it("returns to the rail at once under reduced motion", () => {
  vi.useFakeTimers();
  mount(true);

  act(() => root?.render(<Harness drawerOpen={false} />));
  expect(mini).toBe(true);
});

it("labels a rail tile on one clipped line, hidden from screen readers", () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<RailLabel name="Research" unread />));
  const label = container.querySelector("[data-rail-label]");

  expect(label?.getAttribute("aria-hidden")).toBe("true");
  expect(label?.getAttribute("dir")).toBe("auto");
  const classes = label?.className.split(" ") ?? [];
  expect(classes).toEqual(
    expect.arrayContaining([
      "whitespace-nowrap",
      "text-ellipsis",
      "overflow-x-clip",
      "text-caption",
      "font-semibold",
    ]),
  );
  expect(classes).not.toContain("truncate");
  expect(classes.some((name) => name.startsWith("line-clamp"))).toBe(false);
});
