import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { MCP_OAUTH_CHANNEL } from "../../../src/lib/integrations/mcp-oauth-channel";
import { captureScreenshot } from "../../helpers/helpers";

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ json: body }) });

const SESSION = "mcp-client-setup-session";

// Fork only. Every request is mocked, the switch included, so this runs whatever the API's env says.
test("enters a client ID on the approval card and connects", async ({ page }, testInfo) => {
  const browserOrigin = new URL(testInfo.project.use.baseURL!).origin;
  const message = "Incompatible auth server: does not support dynamic client registration";
  let server: McpServer = {
    id: "mcp-client-setup-server",
    spaceId: "mcp-client-setup-space",
    slug: "notes-mcp",
    name: "Notes MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.notes.test/mcp",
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
  const approved: unknown[] = [];
  const context = page.context();
  await context.route("**/rpc/forkMcp/clientSetup", (route) => json(route, { enabled: true }));
  await context.route("**/rpc/mcp/servers/list", (route) => json(route, [server]));
  await context.route("**/rpc/mcp/servers/update", async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { id: string; config: { slug: string; oauthClient?: { clientId: string } } };
    };
    expect(input).toMatchObject({
      id: server.id,
      config: { slug: "notes-mcp", oauthClient: { clientId: "notes-client.apps.example.test" } },
    });
    server = { ...server, oauthClientId: input.config.oauthClient!.clientId, revision: 2 };
    await json(route, server);
  });
  await context.route("**/rpc/mcp/oauth/begin", async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      json: { serverId: server.id, redirectUri: `${browserOrigin}/mcp/oauth/callback` },
    });
    if (!server.oauthClientId) {
      await json(
        route,
        { defined: false, code: MCP_OAUTH_CLIENT_REQUIRED, status: 400, message },
        400,
      );
      return;
    }
    await json(route, {
      status: "authorization_required",
      sessionId: SESSION,
      authorizationUrl: `${browserOrigin}/e2e/fork/mcp/provider-sign-in`,
    });
  });
  // The provider's sign-in, ending as the app's callback page ends a finished one.
  await context.route("**/e2e/fork/mcp/provider-sign-in", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<script>
        const channel = new BroadcastChannel(${JSON.stringify(MCP_OAUTH_CHANNEL)});
        channel.postMessage({ type: "mcp-oauth-complete", sessionId: ${JSON.stringify(SESSION)} });
        channel.close();
        window.close();
      </script>`,
    }),
  );
  await context.route("**/rpc/mcp/assignments/approve", async (route) => {
    approved.push((route.request().postDataJSON() as { json: unknown }).json);
    await json(route, { ok: true });
  });

  await page.goto("/e2e/fork/mcp/mcp-client-setup.html");
  const card = page.getByTestId("mcp-approval-card");
  await card.getByRole("button", { name: "Authorize", exact: true }).click();

  await expect(card.getByRole("alert")).toHaveText("Needs an OAuth client ID");
  const form = card.getByTestId("fork-mcp-client-form");
  await expect(form.getByLabel("Redirect URI")).toHaveValue(`${browserOrigin}/mcp/oauth/callback`);
  const save = form.getByRole("button", { name: "Save and authorize", exact: true });
  await expect(save).toBeDisabled();
  await form.getByLabel("OAuth client ID", { exact: true }).fill("notes-client.apps.example.test");
  await captureScreenshot(page, testInfo, "fork-mcp-card-client-id");

  const popupPromise = page.waitForEvent("popup");
  await save.click();
  const popup = await popupPromise;
  await expect.poll(() => popup.isClosed()).toBe(true);

  await expect(card.getByText("Connected")).toBeVisible();
  await expect(form).toHaveCount(0);
  expect(approved).toEqual([
    {
      botId: "fixture-bot",
      serverId: server.id,
      threadId: "fixture-thread",
      messageId: "fixture-message",
    },
  ]);
  await captureScreenshot(page, testInfo, "fork-mcp-card-connected");
});
