// @vitest-environment jsdom
import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server: McpServer = {
  id: "server-1",
  spaceId: "space-1",
  slug: "notes",
  name: "Notes",
  description: "",
  transport: "streamable_http",
  endpoint: "https://notes.example.test/mcp",
  command: null,
  hasArgs: false,
  envKeys: [],
  fileKeys: [],
  headerKeys: [],
  hasSecret: false,
  oauthStatus: "none",
  oauthClientId: null,
  enabled: true,
  verbatimResults: false,
  revision: 1,
  health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const calls = vi.hoisted(() => ({
  clientSetup: vi.fn(async () => ({ enabled: true })),
  oauthBegin: vi.fn(),
  approve: vi.fn(async () => ({ ok: true })),
  list: vi.fn(),
  update: vi.fn(async () => ({})),
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = {
    forkMcp: { clientSetup: calls.clientSetup },
    mcp: {
      oauth: { begin: calls.oauthBegin },
      assignments: { approve: calls.approve },
      servers: { list: calls.list, update: calls.update },
    },
  };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + (index ? values[index - 1] : "") + part, ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { McpApprovalCard } from "../../pages/shell/chat/message-cards";

const clientRequired = () =>
  Object.assign(new Error("Incompatible auth server"), { code: MCP_OAUTH_CLIENT_REQUIRED });

let search = "";
function Search() {
  search = useLocation().search;
  return null;
}

beforeEach(() => {
  calls.oauthBegin.mockReset();
  calls.oauthBegin
    .mockRejectedValueOnce(clientRequired())
    .mockResolvedValue({ status: "already_connected" });
  calls.list.mockReset().mockResolvedValue([server]);
  calls.update.mockClear();
  calls.approve.mockClear();
  calls.clientSetup.mockResolvedValue({ enabled: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderCard() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/app/bot"]}>
          <Search />
          <McpApprovalCard
            botId="bot"
            threadId="thread"
            messageId="message"
            block={{
              kind: "mcp_approval",
              name: "Notes",
              serverId: "server-1",
              transport: "streamable_http",
              endpoint: "https://notes.example.test/mcp",
              needsOAuth: true,
              status: "pending",
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((item) => item.textContent === name);
  const form = () => host.querySelector<HTMLFormElement>("[data-testid=fork-mcp-client-form]");
  return {
    host,
    button,
    form,
    unmount: () => act(async () => root.unmount()),
    async authorizeUntilForm() {
      await act(async () => button("Authorize")?.click());
      await vi.waitFor(() => expect(form()).not.toBeNull());
    },
    async type(label: string, value: string) {
      const input = [...host.querySelectorAll("label")].find((item) => item.textContent === label)
        ?.control as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
  };
}

it("asks for a client ID, saves it to the same server, then signs in and approves", async () => {
  const card = await renderCard();
  try {
    await card.authorizeUntilForm();
    expect(card.host.textContent).toContain("Needs an OAuth client ID");
    expect(card.button("Save and authorize")?.disabled).toBe(true);
    expect(card.button("Authorize")?.parentElement?.hidden).toBe(true);
    await card.type("OAuth client ID", " client-1.apps.example.test ");
    await card.type("OAuth client secret (optional)", "fake-secret");
    await act(async () => card.button("Save and authorize")?.click());

    await vi.waitFor(() => expect(calls.approve).toHaveBeenCalledOnce());
    expect(calls.update).toHaveBeenCalledExactlyOnceWith({
      id: "server-1",
      config: expect.objectContaining({
        slug: "notes",
        endpoint: "https://notes.example.test/mcp",
        oauthClient: expect.objectContaining({
          clientId: "client-1.apps.example.test",
          clientSecret: "fake-secret",
        }),
      }),
    });
    expect(calls.update.mock.invocationCallOrder[0]).toBeLessThan(
      calls.oauthBegin.mock.invocationCallOrder[1]!,
    );
    expect(calls.oauthBegin).toHaveBeenCalledTimes(2);
    expect(calls.oauthBegin).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverId: "server-1" }),
    );
    expect(card.form()).toBeNull();
    expect(card.host.textContent).toContain("Connected");
    expect(card.host.innerHTML).not.toContain("fake-secret");
  } finally {
    await card.unmount();
  }
});

it("leaves the card pending when the form is cancelled", async () => {
  const card = await renderCard();
  try {
    await card.authorizeUntilForm();
    await act(async () => card.button("Cancel")?.click());
    expect(card.form()).toBeNull();
    expect(calls.update).not.toHaveBeenCalled();
    expect(calls.approve).not.toHaveBeenCalled();
    expect(card.button("Authorize")?.parentElement?.hidden).toBe(false);
    expect(card.button("Authorize")?.disabled).toBe(false);
    expect(card.button("Not now")?.disabled).toBe(false);
  } finally {
    await card.unmount();
  }
});

it("opens Manage MCP servers on the same server", async () => {
  const card = await renderCard();
  try {
    await card.authorizeUntilForm();
    await act(async () => card.button("Open in Manage MCP servers")?.click());
    expect(new URLSearchParams(search).get("mcp")).toBe("server-1");
  } finally {
    await card.unmount();
  }
});

it("keeps upstream's card, with only the error, while the switch is off", async () => {
  calls.clientSetup.mockResolvedValue({ enabled: false });
  const card = await renderCard();
  try {
    await act(async () => card.button("Authorize")?.click());
    await vi.waitFor(() => expect(calls.clientSetup).toHaveBeenCalled());
    await act(async () => undefined);
    expect(card.host.textContent).toContain("Needs an OAuth client ID");
    expect(card.form()).toBeNull();
  } finally {
    await card.unmount();
  }
});
