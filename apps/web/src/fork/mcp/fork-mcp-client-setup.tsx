import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ReactNode } from "react";
import { Suspense, useState } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorCode } from "../../lib/query/user-error";

const McpClientIdForm = lazyComponent(() =>
  import("./fork-mcp-client-form").then((module) => module.McpClientIdForm),
);

/**
 * The MCP approval card's slot for a server that needs a pre-registered OAuth client: once sign-in
 * fails for want of a client ID, `form` asks for one on the card in place of the card's own
 * buttons (`open`), saves it to the same server and calls `retry`. It never opens while the
 * server's switch is off, so the card stays upstream's.
 */
export function useForkMcpClientSetup(serverId: string) {
  const client = useSpaceRpc();
  const [open, setOpen] = useState(false);
  return {
    open,
    offer(error: unknown) {
      if (errorCode(error) !== MCP_OAUTH_CLIENT_REQUIRED) return;
      void bestEffort("fork.mcp_client_setup_switch", client.forkMcp.clientSetup()).then(
        (setup) => {
          if (setup?.enabled) setOpen(true);
        },
      );
    },
    form(retry: () => void): ReactNode {
      if (!open) return null;
      return (
        <Suspense fallback={null}>
          <McpClientIdForm
            serverId={serverId}
            onClose={() => setOpen(false)}
            onSaved={() => {
              setOpen(false);
              retry();
            }}
          />
        </Suspense>
      );
    },
  };
}
