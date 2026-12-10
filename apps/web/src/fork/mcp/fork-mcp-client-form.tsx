import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, FieldGroup, FieldLabel, Input } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import { ErrorNotice } from "../../components/ErrorNotice";
import { mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorDetails } from "../../lib/query/user-error";
import { mcpServerConfig, mcpServerDraftFor } from "../../pages/integrations/McpServerForm";
import { searchString, withShellOverlay } from "../../pages/shell/shell-overlay-url";

class McpServerGoneError extends Error {}

/**
 * Asks for the OAuth client a server without client registration needs, on its approval card,
 * and saves it to that same server, as editing it in Manage MCP servers does.
 */
export function McpClientIdForm({
  serverId,
  onSaved,
  onClose,
}: {
  serverId: string;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const queries = useSpaceQueries();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const routed = useInRouterContext();
  const save = useSave({
    save: async (_, rpc) => {
      const server = (await rpc.mcp.servers.list()).find((item) => item.id === serverId);
      if (!server) throw new McpServerGoneError(t`This server was removed.`);
      const draft = {
        ...mcpServerDraftFor(server, { allBots: false, botIds: [] }, true),
        oauthClientId: clientId,
        oauthClientSecret: clientSecret,
      };
      await rpc.mcp.servers.update({
        id: server.id,
        config: {
          ...mcpServerConfig(draft, server),
          slug: server.slug,
          description: server.description,
          enabled: server.enabled,
        },
      });
    },
    stale: [queries.mcp.servers.list.queryKey()],
    onSaved: () => {
      setClientSecret("");
      onSaved();
    },
  });
  return (
    <form
      data-testid="fork-mcp-client-form"
      className="mt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (clientId.trim()) save.run();
      }}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}-client-id`}>
            <Trans>OAuth client ID</Trans>
          </FieldLabel>
          <Input
            id={`${id}-client-id`}
            required
            autoComplete="off"
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-client-secret`}>
            <Trans>OAuth client secret (optional)</Trans>
          </FieldLabel>
          <Input
            id={`${id}-client-secret`}
            type="password"
            autoComplete="new-password"
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-redirect-uri`}>
            <Trans>Redirect URI</Trans>
          </FieldLabel>
          <Input
            id={`${id}-redirect-uri`}
            readOnly
            value={mcpOAuthRedirectUri()}
            onFocus={(event) => event.target.select()}
          />
        </Field>
      </FieldGroup>
      {save.error ? (
        <div className="mt-2">
          <ErrorNotice error={errorDetails(save.error, t`Could not save the OAuth client`)} />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!clientId.trim() || save.pending}>
          <Trans>Save and authorize</Trans>
        </Button>
        <Button type="button" variant="secondary" disabled={save.pending} onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        {routed ? <OpenInManageLink serverId={serverId} /> : null}
      </div>
    </form>
  );
}

/** Opens the existing Manage MCP servers overlay on this server's form. */
function OpenInManageLink({ serverId }: { serverId: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <Button
      type="button"
      variant="link"
      onClick={() =>
        navigate(
          {
            search: searchString(
              withShellOverlay(new URLSearchParams(location.search), { kind: "mcp", serverId }),
            ),
          },
          { replace: true },
        )
      }
    >
      <Trans>Open in Manage MCP servers</Trans>
    </Button>
  );
}
