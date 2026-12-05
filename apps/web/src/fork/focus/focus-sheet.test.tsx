// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  goals: { summary: vi.fn(), list: vi.fn(), setNudgePaused: vi.fn(), nudgeSettings: vi.fn() },
  bots: { list: vi.fn() },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => null,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: parts }, ...values),
    i18n: { locale: "en" },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { ForkRosterTileBadge, ForkSidebarHeaderSlot } from "../fork-slots";
import { FocusPage } from "./FocusPage";
import { openFocusSheet } from "./focus-sheet";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let location = "";

const lastHour = new Date(Date.now() - 3_600_000).toISOString();
function goal(itemId: string, botId: string, status: string) {
  return {
    itemId,
    botId,
    title: itemId,
    itemStatus: "open",
    status,
    reason: { kind: status === "moving" ? "run_active" : "nothing_scheduled" },
    lastProgressAt: lastHour,
    wakesAt: null,
    lapsesAt: null,
    nudgeAt: null,
    nudgeOff: null,
    nudgePaused: false,
    nudge: { autoInRow: 0, last: null, hold: null, manual: null },
    canNudge: true,
    hubTasks: [],
    officeTaskId: null,
    officeTaskUrl: null,
  };
}
const bot = (id: string, name: string) => ({ id, name, color: "blue", avatarSet: null });

function setWidth(desktop: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setWidth(false);
  rpcMock.goals.summary.mockReset().mockResolvedValue({ enabled: true, bots: [] });
  rpcMock.goals.nudgeSettings.mockReset().mockResolvedValue({
    autoNudge: false,
    pausedUntil: null,
    stallMinutes: 120,
    capUntil: null,
    pausedBotIds: [],
  });
  const goals = [goal("Ship it", "chief", "moving"), goal("Fix the test", "research", "stalled")];
  rpcMock.goals.list.mockReset().mockImplementation(async (input?: { botId?: string }) => ({
    goals: goals.filter((row) => !input?.botId || row.botId === input.botId),
    botRows: [],
  }));
  rpcMock.bots.list
    .mockReset()
    .mockResolvedValue([bot("chief", "Chief"), bot("research", "Research")]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function Where() {
  const here = useLocation();
  location = here.pathname + here.search;
  return null;
}

async function render(path: string, element: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <QueryClientProvider client={client}>
          <Routes>
            <Route path="*" element={element} />
          </Routes>
          <Where />
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  );
  await settle();
}

async function settle() {
  for (let pass = 0; pass < 5; pass += 1) await act(flush);
}

const rows = () =>
  [...document.querySelectorAll("[data-goal-row]")].map((row) => row.getAttribute("data-goal-row"));
const pressed = () =>
  [...document.querySelectorAll('[data-focus-bot-chip][aria-pressed="true"]')].map((chip) =>
    chip.getAttribute("data-focus-bot-chip"),
  );
const chip = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-focus-bot-chip="${id}"]`);

async function click(element: HTMLElement | null) {
  if (!element) throw new Error("missing element");
  await act(async () => element.click());
  await settle();
}

it("on the page, a bot chip filters the board and writes ?bot=", async () => {
  await render("/app/focus", <FocusPage />);
  expect(pressed()).toEqual(["all"]);
  // Worst first, each with its worst status.
  expect(
    [...document.querySelectorAll("[data-focus-bot-chip]")].map((element) => [
      element.getAttribute("data-focus-bot-chip"),
      element.getAttribute("data-focus-bot-chip-status"),
    ]),
  ).toEqual([
    ["all", null],
    ["research", "stalled"],
    ["chief", "moving"],
  ]);
  expect(chip("research")?.getAttribute("aria-label")).toBe("Research, Stalled");

  await click(chip("research"));
  expect(location).toBe("/app/focus?bot=research");
  expect(rows()).toEqual(["Fix the test"]);

  await click(chip("all"));
  expect(location).toBe("/app/focus");
  expect(rows()).toEqual(["Fix the test", "Ship it"]);
});

it("on the page, a ?bot= deep link picks that bot's chip", async () => {
  await render("/app/focus?bot=chief", <FocusPage />);
  expect(pressed()).toEqual(["chief"]);
  expect(rows()).toEqual(["Ship it"]);
});

it("below 768 px the Focus button opens the sheet with every bot, and a chip filters it", async () => {
  await render("/app/chief", <ForkSidebarHeaderSlot />);
  await click(document.querySelector("[data-fork-focus-button]"));
  expect(location).toBe("/app/chief");
  expect(document.querySelector("[data-focus-sheet]")).not.toBeNull();
  expect(pressed()).toEqual(["all"]);
  expect(rows()).toEqual(["Fix the test", "Ship it"]);
  expect(document.querySelector("[data-focus-open-board]")?.getAttribute("href")).toBe(
    "/app/focus",
  );

  await click(chip("chief"));
  expect(rows()).toEqual(["Ship it"]);
  expect(document.querySelector("[data-focus-open-board]")?.getAttribute("href")).toBe(
    "/app/focus?bot=chief",
  );
});

it("opens the sheet on a bot through openFocusSheet, and closes it when the sheet navigates", async () => {
  await render("/app/chief", <ForkSidebarHeaderSlot />);
  act(() => {
    expect(openFocusSheet("research")).toBe(true);
  });
  await settle();
  expect(pressed()).toEqual(["research"]);
  expect(rows()).toEqual(["Fix the test"]);

  await click(document.querySelector<HTMLElement>("[data-focus-open-board]"));
  expect(location).toBe("/app/focus?bot=research");
  expect(document.querySelector("[data-focus-sheet]")).toBeNull();
});

it("from 768 px up the Focus button and openFocusSheet open the page", async () => {
  setWidth(true);
  await render("/app/chief", <ForkSidebarHeaderSlot />);
  await click(document.querySelector("[data-fork-focus-button]"));
  expect(location).toBe("/app/focus");

  await render("/app/chief", <ForkSidebarHeaderSlot />);
  act(() => {
    openFocusSheet("research");
  });
  await settle();
  expect(location).toBe("/app/focus?bot=research");
  expect(document.querySelector("[data-focus-sheet]")).toBeNull();
});

it("from 768 px up with the mini rail, the Focus button opens the sheet with the bot chips", async () => {
  setWidth(true);
  await render("/app/chief", <ForkSidebarHeaderSlot mini />);
  await click(document.querySelector("[data-fork-focus-button]"));
  expect(location).toBe("/app/chief");
  expect(document.querySelector("[data-focus-sheet]")).not.toBeNull();
  expect(pressed()).toEqual(["all"]);
  expect(chip("research")).not.toBeNull();
});

it("leaves an open sheet open when the rail is turned off", async () => {
  setWidth(true);
  await render("/app/chief", <ForkSidebarHeaderSlot mini />);
  await click(document.querySelector("[data-fork-focus-button]"));
  await render("/app/chief", <ForkSidebarHeaderSlot mini={false} />);
  expect(location).toBe("/app/chief");
  expect(document.querySelector("[data-focus-sheet]")).not.toBeNull();
});

it("from 768 px up with the mini rail, the goal badge is a mark and the bot's goals open in the sheet", async () => {
  setWidth(true);
  rpcMock.goals.summary.mockResolvedValue({
    enabled: true,
    bots: [{ botId: "research", marks: [{ status: "stalled", lapsesAt: null }] }],
  });
  const layout = { centred: true, avatarSize: 40, paddingTop: 4 };
  await render(
    "/app/chief",
    <>
      <ForkSidebarHeaderSlot mini />
      <ForkRosterTileBadge botId="research" layout={layout} />
    </>,
  );
  // Nat, 5 Dec 2026: the mini rail's badge is no control, so a tap reaches the tile's chat.
  expect(document.querySelector("[data-goal-badge]")?.tagName).toBe("SPAN");
  expect(document.querySelector("button[data-goal-badge]")).toBeNull();
  act(() => {
    expect(openFocusSheet("research")).toBe(true);
  });
  await settle();
  expect(location).toBe("/app/chief");
  expect(pressed()).toEqual(["research"]);
  expect(rows()).toEqual(["Fix the test"]);
});

it("does nothing while no Focus button is mounted", () => {
  expect(openFocusSheet("research")).toBe(false);
});

it("shows a finished goal (D20) as Finished? Close it, never counted as Stalled", async () => {
  const finished = {
    ...goal("Ship the report", "chief", "finished"),
    reason: { kind: "hub_finished" },
    hubTasks: [{ id: "T-1", state: "done", fromNotes: false, url: null }],
  };
  rpcMock.goals.list.mockResolvedValue({
    goals: [goal("Ship it", "chief", "moving"), finished, goal("Fix it", "research", "waiting")],
    botRows: [],
  });
  await render("/app/focus", <FocusPage />);
  // After Waiting, before Moving.
  expect(rows()).toEqual(["Fix it", "Ship the report", "Ship it"]);
  const row = document.querySelector('[data-goal-row="Ship the report"]');
  expect(row?.getAttribute("data-goal-status")).toBe("finished");
  expect(row?.textContent).toContain("Finished? Close it");
  expect(row?.textContent).toContain("All linked hub tasks are done");
  const count = (status: string) =>
    document.querySelector(`[data-focus-count="${status}"]`)?.textContent;
  expect(count("stalled")).toBe("Stalled0");
  expect(count("moving")).toBe("Moving1");
  expect(chip("chief")?.getAttribute("data-focus-bot-chip-status")).toBe("finished");
  expect(chip("chief")?.getAttribute("aria-label")).toBe("Chief, Finished? Close it");
});
