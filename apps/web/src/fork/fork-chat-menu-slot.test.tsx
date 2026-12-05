// @vitest-environment jsdom

import type { Bot, Group } from "@rakazo/contracts";
import type { GoalsSummaryOutput } from "@rakazo/contracts/fork";
import { flush } from "@rakazo/core/test-async";
import { ContextMenu } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Fork only: "Goals" in a bot's chat menu (docs/plans/focus-board.md, "Phone badge and goal sheet").

const rpcMock = vi.hoisted(() => ({
  goals: { summary: vi.fn(), list: vi.fn(), nudgeSettings: vi.fn() },
  bots: { list: vi.fn() },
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
    i18n: { locale: "en", date: () => "" },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { BotContextMenu } from "../pages/shell/chat/bot-context-menu";
import { ChatContextMenu } from "../pages/shell/chat/chat-context-menu";
import { ForkSidebarHeaderSlot } from "./fork-slots";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let location = "";

function setWidth(desktop: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setWidth(true);
  rpcMock.goals.list.mockReset().mockResolvedValue({ goals: [], botRows: [] });
  rpcMock.goals.nudgeSettings.mockReset().mockResolvedValue({
    autoNudge: false,
    pausedUntil: null,
    stallMinutes: 120,
    capUntil: null,
    pausedBotIds: [],
  });
  rpcMock.bots.list.mockReset().mockResolvedValue([]);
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

const chat = { id: "research", name: "Research", pinned: false, sectionId: null, unread: false };
const noop = () => undefined;
const menuProps = {
  rpc: {} as ComponentProps<typeof ChatContextMenu>["rpc"],
  sections: [],
  spaceId: "space",
  onClose: noop,
  refreshBots: async () => undefined,
  read: { markBotRead: vi.fn(), markBotUnread: vi.fn(), toggleGroupUnread: vi.fn() },
  snooze: noop,
  dialogs: {} as ComponentProps<typeof ChatContextMenu>["dialogs"],
  openChatSettings: noop,
  navigate: noop,
};

async function render(
  summary: GoalsSummaryOutput,
  menu: ReactNode,
  { mini = false }: { mini?: boolean } = {},
) {
  rpcMock.goals.summary.mockReset().mockResolvedValue(summary);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/app/chief"]}>
        <QueryClientProvider client={client}>
          <ForkSidebarHeaderSlot mini={mini} />
          <ContextMenu open>{menu}</ContextMenu>
          <Where />
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  );
  for (let pass = 0; pass < 5; pass += 1) await act(flush);
}

const botMenu = () => (
  <ChatContextMenu {...menuProps} bot={chat as unknown as Bot} group={undefined} />
);
const item = () => document.querySelector<HTMLElement>("[data-fork-goals-menu-item]");
const stalled = {
  enabled: true,
  bots: [{ botId: "research", marks: [{ status: "stalled" as const, lapsesAt: null }] }],
};

it("shows no Goals item with the switch off", async () => {
  await render({ enabled: false, bots: [] }, botMenu());
  expect(document.querySelector('[data-slot="context-menu-item"]')).not.toBeNull();
  expect(item()).toBeNull();
});

it("shows no Goals item for a group", async () => {
  await render(
    stalled,
    <ChatContextMenu {...menuProps} bot={undefined} group={chat as unknown as Group} />,
  );
  expect(document.querySelector('[data-slot="context-menu-item"]')).not.toBeNull();
  expect(item()).toBeNull();
});

it("leaves the menu as upstream's when nothing fills the slot", async () => {
  await render(
    stalled,
    <BotContextMenu
      bot={chat}
      onClose={noop}
      onTogglePinned={noop}
      sections={[]}
      onMoveToSection={noop}
      onCreateSection={noop}
      onToggleUnread={noop}
      snoozed={false}
      onSnooze={noop}
      onEdit={noop}
      onDuplicate={noop}
      onClear={noop}
      onArchive={noop}
      onDelete={noop}
    />,
  );
  expect(item()).toBeNull();
});

it("shows Goals for a bot with its worst status, and opens the page with the full sidebar", async () => {
  await render(stalled, botMenu());
  expect(item()?.getAttribute("data-fork-goals-menu-item")).toBe("research");
  expect(item()?.textContent).toBe("GoalsStalled1");
  await act(async () => item()?.click());
  expect(location).toBe("/app/focus?bot=research");
  expect(document.querySelector("[data-focus-sheet]")).toBeNull();
});

it("opens the Focus sheet on the bot with the mini rail", async () => {
  await render(stalled, botMenu(), { mini: true });
  await act(async () => item()?.click());
  for (let pass = 0; pass < 5; pass += 1) await act(flush);
  expect(location).toBe("/app/chief");
  expect(document.querySelector("[data-focus-sheet]")).not.toBeNull();
  // Filtered to the bot: its "Open full board" link keeps it.
  expect(document.querySelector("[data-focus-open-board]")?.getAttribute("href")).toBe(
    "/app/focus?bot=research",
  );
});
