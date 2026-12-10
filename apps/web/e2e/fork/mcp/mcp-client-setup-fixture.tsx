import { I18nProvider } from "@lingui/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { bootstrapI18n, i18n } from "../../../src/lib/locale/i18n";
import { queryClient } from "../../../src/lib/query/query";
import { McpApprovalCard } from "../../../src/pages/shell/chat/message-cards";
import "../../../src/styles.css";

// The approval card a bot's add_mcp_server posts, alone on a page; its requests are mocked.
void bootstrapI18n("en").then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <main className="mx-auto max-w-xl p-6">
            <McpApprovalCard
              botId="fixture-bot"
              threadId="fixture-thread"
              messageId="fixture-message"
              block={{
                kind: "mcp_approval",
                name: "Notes MCP",
                serverId: "mcp-client-setup-server",
                transport: "streamable_http",
                endpoint: "https://mcp.notes.test/mcp",
                needsOAuth: true,
                status: "pending",
              }}
            />
          </main>
        </BrowserRouter>
      </QueryClientProvider>
    </I18nProvider>,
  );
});
