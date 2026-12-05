// @vitest-environment jsdom

import type { GoalsSummaryOutput } from "@rakazo/contracts/fork";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  goals: { summary: vi.fn(), list: vi.fn(), setNudgePaused: vi.fn() },
}));
vi.mock("../lib/query/rpc", () => ({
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
vi.mock("@lingui/core/macro", () => ({
  plural: (count: number, forms: { one: string; other: string }) =>
    (count === 1 ? forms.one : forms.other).replace("#", String(count)),
}));
vi.mock("../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { ForkPhoneMenuSlot, ForkRosterTileBadge, ForkSidebarHeaderSlot } from "./fork-slots";

const layout = { centred: false, avatarSize: 38, paddingTop: 4 };
const miniLayout = { centred: true, avatarSize: 40, paddingTop: 4 };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(summary: GoalsSummaryOutput, slot: ReactNode) {
  rpcMock.goals.summary.mockReset().mockResolvedValue(summary);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>{slot}</QueryClientProvider>
      </MemoryRouter>,
    ),
  );
  await act(flush);
}

const later = new Date(Date.now() + 3_600_000).toISOString();

it("renders no Focus button and no badge with the switch off", async () => {
  await render(
    { enabled: false, bots: [] },
    <>
      <ForkSidebarHeaderSlot />
      <ForkRosterTileBadge botId="b1" layout={layout} />
    </>,
  );
  expect(host.innerHTML).toBe("");
});

it("renders nothing outside the app's router and query client", () => {
  act(() => root.render(<ForkSidebarHeaderSlot />));
  expect(host.innerHTML).toBe("");
});

it("shows the Focus button with the switch on", async () => {
  await render({ enabled: true, bots: [] }, <ForkSidebarHeaderSlot />);
  expect(host.querySelector("[data-fork-focus-button]")?.getAttribute("aria-label")).toBe("Focus");
});

it("shows the Focus button at every width, in the header and the mini rail", async () => {
  for (const mini of [false, true]) {
    await render({ enabled: true, bots: [] }, <ForkSidebarHeaderSlot mini={mini} />);
    const button = host.querySelector("[data-fork-focus-button]");
    expect(button).not.toBeNull();
    expect(button?.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(button?.className).not.toMatch(/md:inline-flex/);
  }
});

it("adds no Focus entry to the phone footer menu, even with the switch on", async () => {
  await render({ enabled: true, bots: [] }, <ForkPhoneMenuSlot onOpen={() => {}} />);
  expect(host.innerHTML).toBe("");
});

it("badges a bot only when its worst goal is Needs you or Stalled (D9)", async () => {
  await render(
    {
      enabled: true,
      bots: [
        { botId: "moving", marks: [{ status: "moving", lapsesAt: null }] },
        {
          botId: "stalled",
          marks: [
            { status: "stalled", lapsesAt: null },
            { status: "stalled", lapsesAt: null },
            { status: "waiting", lapsesAt: later },
          ],
        },
      ],
    },
    <>
      <ForkRosterTileBadge botId="moving" layout={layout} />
      <ForkRosterTileBadge botId="stalled" layout={layout} />
    </>,
  );
  const badges = host.querySelectorAll("[data-goal-badge]");
  expect(badges).toHaveLength(1);
  expect(badges[0]?.getAttribute("data-goal-badge")).toBe("stalled");
  expect(badges[0]?.getAttribute("aria-label")).toBe("2 goals stalled. Show goals");
});

it("shows Needs you over Stalled", async () => {
  await render(
    {
      enabled: true,
      bots: [
        {
          botId: "b1",
          marks: [
            { status: "stalled", lapsesAt: null },
            { status: "needs_you", lapsesAt: null },
          ],
        },
      ],
    },
    <ForkRosterTileBadge botId="b1" layout={layout} />,
  );
  expect(host.querySelector("[data-goal-badge]")?.getAttribute("aria-label")).toBe(
    "1 goal needs you. Show goals",
  );
});

it("keeps the badge a button in the list and tiles", async () => {
  const summary: GoalsSummaryOutput = {
    enabled: true,
    bots: [{ botId: "b1", marks: [{ status: "needs_you", lapsesAt: null }] }],
  };
  await render(summary, <ForkRosterTileBadge botId="b1" layout={layout} />);
  expect(host.querySelector("button[data-goal-badge]")).not.toBeNull();
  await render(
    summary,
    <ForkRosterTileBadge botId="b1" layout={{ centred: true, avatarSize: 56, paddingTop: 8 }} />,
  );
  expect(host.querySelector("button[data-goal-badge]")).not.toBeNull();
});

it("draws the badge as a mark only in the mini rail, so a tap reaches the tile (Nat, 5 Dec 2026)", async () => {
  await render(
    {
      enabled: true,
      bots: [{ botId: "b1", marks: [{ status: "needs_you", lapsesAt: null }] }],
    },
    <ForkRosterTileBadge botId="b1" layout={miniLayout} />,
  );
  const mark = host.querySelector("[data-goal-badge]");
  expect(mark?.tagName).toBe("SPAN");
  expect(mark?.getAttribute("data-goal-badge")).toBe("needs_you");
  expect(mark?.getAttribute("aria-hidden")).toBe("true");
  expect(mark?.className).toContain("pointer-events-none");
  expect(mark?.className).not.toContain("before:");
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector("[tabindex]")).toBeNull();
});
