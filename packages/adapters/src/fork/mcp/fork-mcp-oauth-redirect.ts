import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isLocalhostOrLoopbackIp } from "@rakazo/contracts";
import type { StoredMcpOAuthProvider } from "../../mcp/mcp-oauth.js";

/**
 * A dynamically registered client is bound to the redirect URIs it registered with. When a
 * later sign-in uses another redirect, the stored client cannot be used for it, but it and its
 * tokens must survive until the new sign-in has completed. This file holds that rule.
 */

export const MCP_OAUTH_DESKTOP_ONLY_MESSAGE =
  "This server accepts sign-in only from the Rakazo desktop app. Sign in from the Rakazo desktop app.";

/** RFC 8252 7.3: a loopback redirect matches whatever its port is; everything else matches exactly. */
function sameRedirect(registered: string, wanted: string): boolean {
  if (registered === wanted) return true;
  if (!URL.canParse(registered) || !URL.canParse(wanted)) return false;
  const left = new URL(registered);
  const right = new URL(wanted);
  if (left.protocol !== "http:" || right.protocol !== "http:") return false;
  if (!isLocalhostOrLoopbackIp(left.hostname) || !isLocalhostOrLoopbackIp(right.hostname))
    return false;
  return (
    left.hostname === right.hostname &&
    left.pathname === right.pathname &&
    left.search === right.search
  );
}

/**
 * Whether a stored dynamically registered client cannot take part in a sign-in that uses
 * `redirectUri`. A client with no recorded redirects is never judged stale.
 */
export function registeredClientMissesRedirect(
  client: OAuthClientInformationMixed | undefined,
  redirectUri: string,
): boolean {
  const registered = client && "redirect_uris" in client ? client.redirect_uris : undefined;
  if (!Array.isArray(registered) || registered.length === 0) return false;
  return !registered.some((uri) => typeof uri === "string" && sameRedirect(uri, redirectUri));
}

type Persist<Material, Result> = (
  material: Material,
  storedGrantKey?: string | null,
) => Promise<Result | undefined>;

/**
 * Holds back every storage write of a sign-in that registered a new client, until the write
 * that carries its tokens. Until then the stored client and its tokens stay as they were, so a
 * refresh keeps working; the new client travels in the session and is stored together with
 * the tokens it obtained.
 */
export class StagedClientWrites {
  constructor(private held = false) {}

  get holding(): boolean {
    return this.held;
  }

  /** Start holding when the stored state belongs to another client than `next`. */
  holdIfReplacing(
    stored: { clientInformation?: OAuthClientInformationMixed } | undefined,
    next: OAuthClientInformationMixed | undefined,
  ): void {
    const current = stored?.clientInformation;
    if (current && next && current.client_id !== next.client_id) this.held = true;
  }

  wrap<Material extends { oauth?: { tokens?: unknown } }, Result>(
    persist: Persist<Material, Result>,
  ): Persist<Material, Result> {
    return async (material, storedGrantKey) => {
      if (this.held && material.oauth?.tokens) this.held = false;
      if (this.held) return undefined;
      return persist(material, storedGrantKey);
    };
  }
}

/** Drops every storage write: a check of the stored grant must leave it as it is. */
export class DiscardedWrites {
  wrap<Material, Result>(_persist: Persist<Material, Result>): Persist<Material, Result> {
    return async () => undefined;
  }
}

/**
 * Whether the stored grant still authorizes the server, so a stale client needs no new
 * sign-in whatever redirect this attempt uses. `connect` reaches the MCP endpoint with the
 * stored grant; without one (a stdio server) the grant must hold an unexpired token. The
 * provider refreshes through the locked refresh, which stores a rotated grant itself.
 */
export async function storedGrantStillWorks(
  provider: Pick<StoredMcpOAuthProvider, "tokens" | "accessTokenExpiresAt">,
  connect?: () => Promise<void>,
): Promise<boolean> {
  try {
    if (connect) await connect();
    else await provider.tokens();
  } catch {
    return false;
  }
  if (!(await provider.tokens())) return false;
  const expiresAt = provider.accessTokenExpiresAt();
  return connect !== undefined || expiresAt === undefined || Date.now() < expiresAt;
}

/**
 * The state a sign-in starts from when the stored dynamic client cannot serve `redirectUri`:
 * a copy without that client and the tokens obtained with it, so the sign-in registers a
 * client of its own. Undefined when the stored client can be used as it is.
 */
export function withoutStaleClient<
  Material extends {
    oauthClient?: unknown;
    oauth?: { clientInformation?: OAuthClientInformationMixed };
  },
>(material: Material, redirectUri: string): Material | undefined {
  if (material.oauthClient) return undefined;
  if (!registeredClientMissesRedirect(material.oauth?.clientInformation, redirectUri))
    return undefined;
  const { clientInformation: _client, ...kept } = structuredClone(material.oauth ?? {}) as Record<
    string,
    unknown
  >;
  delete kept.tokens;
  delete kept.obtainedAt;
  delete kept.codeVerifier;
  return { ...structuredClone(material), oauth: kept } as Material;
}
