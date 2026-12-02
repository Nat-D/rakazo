import type { AdapterContext } from "@rakazo/adapter-kit";
import type { SecretRef } from "@rakazo/contracts";
import { SecretHeaderRefSchema } from "@rakazo/contracts";
import { secretValuesEqual } from "@rakazo/core/node/secret-ref-value";
import {
  availableInSpace,
  isUniqueViolation,
  organizationServerAt,
  recordSecurityEvent,
} from "@rakazo/db";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import { buildMcpCredentialBlob, parseMcpServerToolArgs } from "../../mcp/mcp-server-tool.js";
import { assertNoMcpEndpointCredential, assertSafeRemoteUrl } from "../../mcp/remote-mcp.js";
import { storeBotWebhookKey } from "../../routines/routine-triggers.js";
import { cardName } from "../../tools/fleet-tools.js";
import type {
  ReadValue,
  Refused,
  SecretWiringDeps,
  SecretWiringRun,
  SecretWiringToolName,
  WiringAudit,
  WiringTarget,
} from "./secret-wiring.js";
import {
  auditRefusal,
  checkSecretWiring,
  isRefused,
  oneLine,
  parseSecretRef,
  pendingWiringCard,
  readSecretRef,
  refused,
} from "./secret-wiring.js";

export type WiringPrepared = {
  ok: true;
  canonical: Record<string, unknown>;
  summary: FleetCardSummary;
};

const WEBHOOK_SLOT = "webhook";
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,120}$/;
const FINGERPRINT_NOTE =
  "Fingerprint: the first 8 characters of sha256sum of the file, without its trailing newline.";

const GIT_WARNING = (bot: string) =>
  `This key also signs ${bot}'s Git deliveries. They will be refused until the Git webhook uses the new key.`;

/**
 * Check, read once for the card, and build the request the owner approves. Nothing is written.
 * A refusal is audited; nothing in it carries the value.
 */
export async function prepareSecretWiring(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  name: SecretWiringToolName,
  args: Record<string, unknown>,
): Promise<WiringPrepared | Refused> {
  const audit: WiringAudit = { tool: name, phase: "preview" };
  const prepared =
    name === "set_child_webhook_secret"
      ? await prepareWebhook(deps, run, args, audit)
      : await prepareMcp(deps, run, args, audit);
  if (!prepared.ok) await auditRefusal(run, audit, prepared);
  return prepared;
}

/** Run what the owner approved: every check again, one read, then the write. */
export async function applySecretWiring(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  name: SecretWiringToolName,
  canonical: Record<string, unknown>,
  context: AdapterContext,
): Promise<Record<string, unknown> | Refused> {
  const audit: WiringAudit = { tool: name, phase: "apply" };
  const applied =
    name === "set_child_webhook_secret"
      ? await applyWebhook(deps, run, canonical, context, audit)
      : await applyMcp(deps, run, canonical, context, audit);
  if (isRefused(applied)) await auditRefusal(run, audit, applied);
  return applied;
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function refLine(ref: SecretRef) {
  return `From: ${oneLine(ref.source)} / ${oneLine(ref.key)}`;
}

function valueLines(value: { length: number; fingerprint: string }) {
  return [`Length: ${value.length} bytes`, `Fingerprint: ${value.fingerprint}`, FINGERPRINT_NOTE];
}

async function hasGitRoutine(deps: Pick<SecretWiringDeps, "prisma">, botId: string) {
  return (await deps.prisma.routine.count({ where: { botId, githubEnabled: true } })) > 0;
}

// Webhook key

async function prepareWebhook(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  args: Record<string, unknown>,
  audit: WiringAudit,
): Promise<WiringPrepared | Refused> {
  const targetBotId = stringArg(args.bot_id);
  const ref = parseSecretRef(args.secret_ref);
  audit.targetBotId = targetBotId;
  audit.sourceName = ref?.source;
  audit.refKey = ref?.key;
  if (run.helper) return refused("helper_call");
  if (!targetBotId) return refused("invalid_request", "Pass bot_id from list_fleet.");
  if (!ref)
    return refused(
      "invalid_request",
      "Pass secret_ref as { source, key }, with key a file name or dir/name.",
    );
  const checked = await checkSecretWiring(deps, run, { targetBotId, ref, use: "webhook_secret" });
  if (!checked.ok) return checked;
  const { source, target } = checked;
  const replaces = target.webhookSecretId !== null;
  if (replaces && (await hasGitRoutine(deps, target.id))) return refused("git_deliveries");
  if (
    await pendingWiringCard(deps.prisma, run, "set_child_webhook_secret", target.id, WEBHOOK_SLOT)
  )
    return refused("pending_card");
  const value = await readSecretRef(deps, run, {
    source,
    ref,
    targetBotId: target.id,
    slotName: WEBHOOK_SLOT,
    phase: "preview",
  });
  if (!value.ok) return value;
  return {
    ok: true,
    canonical: {
      botId: target.id,
      botName: target.name,
      slot: WEBHOOK_SLOT,
      source: ref.source,
      key: ref.key,
      length: value.length,
      fingerprint: value.fingerprint,
      replaces,
    },
    summary: {
      title: `Set the webhook key of ${cardName(target.name)}?`,
      lines: [
        refLine(ref),
        ...valueLines(value),
        replaces ? "Replaces its current key." : "It has no key yet.",
        ...(replaces ? [GIT_WARNING(oneLine(target.name))] : []),
      ],
    },
  };
}

type ApprovedWiring = {
  targetBotId: string;
  ref: SecretRef;
  length: number;
  fingerprint: string;
};

function approvedWiring(canonical: Record<string, unknown>): ApprovedWiring | undefined {
  const ref = parseSecretRef({ source: canonical.source, key: canonical.key });
  const targetBotId = stringArg(canonical.botId);
  if (
    !ref ||
    !targetBotId ||
    typeof canonical.length !== "number" ||
    typeof canonical.fingerprint !== "string"
  )
    return undefined;
  return { targetBotId, ref, length: canonical.length, fingerprint: canonical.fingerprint };
}

/** The one apply read, compared with what the card showed. */
async function readApproved(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  approved: ApprovedWiring,
  source: Parameters<typeof readSecretRef>[2]["source"],
  slotName: string,
): Promise<ReadValue | Refused> {
  const value = await readSecretRef(deps, run, {
    source,
    ref: approved.ref,
    targetBotId: approved.targetBotId,
    slotName,
    phase: "apply",
  });
  if (!value.ok) {
    // A value that no longer passes the strength check is not the one the owner approved.
    return value.reason === "too_short" ||
      value.reason === "too_large" ||
      value.reason === "bad_bytes" ||
      value.reason === "low_variety"
      ? refused("value_changed")
      : value;
  }
  if (value.fingerprint !== approved.fingerprint || value.length !== approved.length)
    return refused("value_changed");
  return value;
}

async function applyWebhook(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  canonical: Record<string, unknown>,
  context: AdapterContext,
  audit: WiringAudit,
): Promise<Record<string, unknown> | Refused> {
  const approved = approvedWiring(canonical);
  if (!approved) return refused("invalid_request", "The approved change is incomplete.");
  audit.targetBotId = approved.targetBotId;
  audit.sourceName = approved.ref.source;
  audit.refKey = approved.ref.key;
  const checked = await checkSecretWiring(deps, run, {
    targetBotId: approved.targetBotId,
    ref: approved.ref,
    use: "webhook_secret",
  });
  if (!checked.ok) return checked;
  const { source, target } = checked;
  const replaces = target.webhookSecretId !== null;
  // The card said whether a key would be replaced; one that appeared since was never warned about.
  if (replaces && canonical.replaces !== true) return refused("target_changed");
  if (replaces && (await hasGitRoutine(deps, target.id))) return refused("git_deliveries");
  const value = await readApproved(deps, run, approved, source, WEBHOOK_SLOT);
  if (!value.ok) return value;
  const result = {
    ok: true,
    configured: true,
    botId: target.id,
    length: value.length,
    fingerprint: value.fingerprint,
  };
  if (replaces && (await storedWebhookKeyEquals(deps, run, target, value.value))) {
    await auditWrite(run, target.id, approved, "webhook", "already_set");
    return { ...result, unchanged: true };
  }
  const saved = await storeBotWebhookKey(
    { prisma: deps.prisma, secretStore: deps.secretStore },
    { id: target.id, spaceId: run.spaceId, userId: run.userId },
    context,
    { replace: true, value: value.value },
  );
  if (!saved) return refused("target_changed");
  await auditWrite(run, target.id, approved, "webhook", "ok");
  return replaces
    ? { ...result, replaced: true, warning: GIT_WARNING(oneLine(target.name)) }
    : result;
}

/** A backend-only read of the stored key, scoped as revealWebhookSecret is, compared and dropped. */
async function storedWebhookKeyEquals(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  target: WiringTarget,
  value: string,
): Promise<boolean> {
  if (!target.webhookSecretId) return false;
  const stored = await deps.prisma.secret.findFirst({
    where: {
      id: target.webhookSecretId,
      userId: run.userId,
      spaceId: run.spaceId,
      kind: "webhook",
    },
    select: { id: true, ciphertext: true },
  });
  if (!stored) return false;
  const current = await deps.secretStore.load(stored.ciphertext, stored.id);
  deps.redact([current]);
  return secretValuesEqual(current, value);
}

async function auditWrite(
  run: SecretWiringRun,
  targetBotId: string,
  approved: ApprovedWiring,
  kind: "webhook" | "mcp",
  outcome: "ok" | "already_set",
  serverId?: string,
) {
  await recordSecurityEvent({
    type: kind === "webhook" ? "credential.changed" : "credential.created",
    userId: run.userId,
    spaceId: run.spaceId,
    metadata: {
      kind,
      via: "ref",
      actorBotId: run.botId,
      runId: run.runId,
      targetBotId,
      sourceName: approved.ref.source,
      refKey: approved.ref.key,
      length: approved.length,
      fingerprint: approved.fingerprint,
      outcome,
      serverId,
    },
  });
}

// MCP server

type McpSlot = { slotName: string; ref: SecretRef; prefix: string; header: boolean };

function mcpSlot(args: Record<string, unknown>): McpSlot | Refused {
  if (args.secret !== undefined || args.headers !== undefined)
    return refused(
      "invalid_request",
      "Pass secret_ref or header_refs, which name where the value lives, never the value.",
    );
  const hasSecret = args.secret_ref !== undefined && args.secret_ref !== null;
  const hasHeaders = args.header_refs !== undefined && args.header_refs !== null;
  if (hasSecret === hasHeaders)
    return refused("invalid_request", "Pass secret_ref or header_refs.");
  if (hasSecret) {
    const ref = parseSecretRef(args.secret_ref);
    if (!ref) return refused("invalid_request", "secret_ref must be { source, key }.");
    return { slotName: "secret", ref, prefix: "", header: false };
  }
  const entries =
    args.header_refs && typeof args.header_refs === "object" && !Array.isArray(args.header_refs)
      ? Object.entries(args.header_refs)
      : [];
  if (entries.length !== 1) return refused("invalid_request", "header_refs takes one header.");
  const [[headerName, raw]] = entries as [[string, unknown]];
  const parsed = SecretHeaderRefSchema.safeParse(raw);
  if (!HEADER_NAME.test(headerName) || !parsed.success)
    return refused(
      "invalid_request",
      'header_refs must be like { "Authorization": { source, key, prefix: "Bearer " } }.',
    );
  const { prefix, ...ref } = parsed.data;
  return { slotName: headerName, ref, prefix: prefix ?? "", header: true };
}

type McpRequest = {
  name: string;
  slug: string;
  transport: "streamable_http" | "sse";
  endpoint: string;
  origin: string;
};

function mcpRequest(args: Record<string, unknown>): McpRequest | Refused {
  if (args.transport === "stdio")
    return refused("invalid_request", "Only remote MCP servers can be wired.");
  const parsed = parseMcpServerToolArgs({
    name: args.name,
    transport: args.transport,
    endpoint: args.endpoint,
  });
  if (!parsed)
    return refused(
      "invalid_request",
      "Invalid MCP server details. Required: name, transport (streamable_http|sse), and an endpoint URL.",
    );
  return {
    name: parsed.name,
    slug: parsed.slug,
    transport: parsed.transport,
    endpoint: parsed.endpoint,
    origin: new URL(parsed.endpoint).origin,
  };
}

async function endpointRefusal(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  request: McpRequest,
): Promise<Refused | undefined> {
  try {
    await assertSafeRemoteUrl(request.endpoint, deps.resolveHostname, {
      allowPrivateEndpoint: deps.mcpAllowPrivateEndpoint,
    });
    assertNoMcpEndpointCredential(request.endpoint);
  } catch (error) {
    return refused(
      "endpoint_refused",
      error instanceof Error ? oneLine(error.message).slice(0, 300) : undefined,
    );
  }
  if (await organizationServerAt(deps.prisma, run, request.endpoint))
    return refused("endpoint_refused", "Your organization already added this MCP server.");
  return undefined;
}

async function sameSlugServer(deps: SecretWiringDeps, run: SecretWiringRun, slug: string) {
  return deps.prisma.mcpServer.findFirst({
    where: { AND: [availableInSpace(run), { slug }] },
    select: { id: true, endpoint: true, userId: true, secretId: true, transport: true },
  });
}

async function prepareMcp(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  args: Record<string, unknown>,
  audit: WiringAudit,
): Promise<WiringPrepared | Refused> {
  const targetBotId = stringArg(args.bot_id);
  audit.targetBotId = targetBotId;
  if (run.helper) return refused("helper_call");
  const slot = mcpSlot(args);
  if ("ok" in slot) return slot;
  audit.sourceName = slot.ref.source;
  audit.refKey = slot.ref.key;
  if (!targetBotId) return refused("invalid_request", "Pass bot_id from list_fleet.");
  const request = mcpRequest(args);
  if ("ok" in request) return request;
  const checked = await checkSecretWiring(deps, run, {
    targetBotId,
    ref: slot.ref,
    use: "mcp_credential",
    origin: request.origin,
  });
  if (!checked.ok) return checked;
  const { source, target } = checked;
  const endpoint = await endpointRefusal(deps, run, request);
  if (endpoint) return endpoint;
  if (await sameSlugServer(deps, run, request.slug)) return refused("name_taken");
  const slotKey = `mcp:${request.slug}`;
  if (await pendingWiringCard(deps.prisma, run, "wire_child_mcp_server", target.id, slotKey))
    return refused("pending_card");
  const value = await readSecretRef(deps, run, {
    source,
    ref: slot.ref,
    targetBotId: target.id,
    slotName: slot.slotName,
    phase: "preview",
  });
  if (!value.ok) return value;
  return {
    ok: true,
    canonical: {
      botId: target.id,
      botName: target.name,
      slot: slotKey,
      name: request.name,
      slug: request.slug,
      transport: request.transport,
      endpoint: request.endpoint,
      slotName: slot.slotName,
      header: slot.header,
      prefix: slot.prefix,
      source: slot.ref.source,
      key: slot.ref.key,
      length: value.length,
      fingerprint: value.fingerprint,
    },
    summary: {
      title: `Connect MCP server “${cardName(request.name)}” to ${cardName(target.name)}?`,
      lines: [
        `Endpoint: ${request.endpoint}`,
        `Origin: ${request.origin}`,
        `Transport: ${request.transport}`,
        `Slug: ${request.slug}`,
        slot.header
          ? `Credential: the ${oneLine(slot.slotName)} header${slot.prefix ? `, after “${oneLine(slot.prefix)}”` : ""}`
          : "Credential: bearer token",
        refLine(slot.ref),
        ...valueLines(value),
        `Only ${oneLine(target.name)} gets this server.`,
      ],
    },
  };
}

async function applyMcp(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  canonical: Record<string, unknown>,
  context: AdapterContext,
  audit: WiringAudit,
): Promise<Record<string, unknown> | Refused> {
  const approved = approvedWiring(canonical);
  const request = mcpRequest(canonical);
  const slotName = stringArg(canonical.slotName);
  const header = canonical.header === true;
  const prefix = typeof canonical.prefix === "string" ? canonical.prefix : "";
  if (!approved || "ok" in request || !slotName || (header && !HEADER_NAME.test(slotName)))
    return refused("invalid_request", "The approved change is incomplete.");
  audit.targetBotId = approved.targetBotId;
  audit.sourceName = approved.ref.source;
  audit.refKey = approved.ref.key;
  const checked = await checkSecretWiring(deps, run, {
    targetBotId: approved.targetBotId,
    ref: approved.ref,
    use: "mcp_credential",
    origin: request.origin,
  });
  if (!checked.ok) return checked;
  const { source, target } = checked;
  const endpoint = await endpointRefusal(deps, run, request);
  if (endpoint) return endpoint;
  const value = await readApproved(deps, run, approved, source, slotName);
  if (!value.ok) return value;
  const result = {
    ok: true,
    botId: target.id,
    name: request.name,
    length: value.length,
    fingerprint: value.fingerprint,
  };
  const slotValue = `${prefix}${value.value}`;
  const existing = await sameSlugServer(deps, run, request.slug);
  if (existing) {
    // A retry after a write that landed: the same server, given to this bot, with this value.
    const same =
      existing.userId === run.userId &&
      existing.endpoint === request.endpoint &&
      existing.transport === request.transport &&
      (await deps.prisma.botMcpServer.count({
        where: { botId: target.id, serverId: existing.id },
      })) > 0 &&
      (await storedMcpSlotEquals(deps, run, existing.secretId, slotName, header, slotValue));
    if (!same) return refused("name_taken");
    await auditWrite(run, target.id, approved, "mcp", "already_set", existing.id);
    return { ...result, serverId: existing.id, unchanged: true };
  }
  const blob = buildMcpCredentialBlob(
    header ? { headers: { [slotName]: slotValue } } : { secret: slotValue },
  );
  if (!blob) return refused("invalid_request", "The approved change is incomplete.");
  const stored = await deps.secretStore.put(blob, context);
  let serverId: string;
  try {
    serverId = await deps.prisma.$transaction(async (tx) => {
      await tx.secret.create({
        data: {
          id: stored.id,
          userId: run.userId,
          spaceId: run.spaceId,
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
      const server = await tx.mcpServer.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          slug: request.slug,
          name: request.name,
          description: "",
          transport: request.transport,
          endpoint: request.endpoint,
          headers: header ? { [slotName]: true } : {},
          secretId: stored.id,
          enabled: true,
        },
        select: { id: true },
      });
      await tx.botMcpServer.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          botId: target.id,
          serverId: server.id,
          allowAllTools: true,
          allowedTools: [],
        },
      });
      return server.id;
    });
  } catch (error) {
    if (isUniqueViolation(error)) return refused("name_taken");
    throw error;
  }
  await auditWrite(run, target.id, approved, "mcp", "ok", serverId);
  await recordSecurityEvent({
    type: "bot.mcp_server.assigned",
    userId: run.userId,
    spaceId: run.spaceId,
    metadata: {
      kind: "mcp",
      actorBotId: run.botId,
      runId: run.runId,
      targetBotId: target.id,
      serverId,
      sourceName: approved.ref.source,
    },
  });
  return { ...result, serverId };
}

/** A backend-only read of the stored credential's one slot, compared and dropped. */
async function storedMcpSlotEquals(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  secretId: string | null,
  slotName: string,
  header: boolean,
  value: string,
): Promise<boolean> {
  if (!secretId) return false;
  const stored = await deps.prisma.secret.findFirst({
    where: { id: secretId, userId: run.userId, spaceId: run.spaceId, kind: "mcp" },
    select: { id: true, ciphertext: true },
  });
  if (!stored) return false;
  const blob = await deps.secretStore.load(stored.ciphertext, stored.id);
  let current: unknown;
  try {
    const parsed = JSON.parse(blob) as { secret?: unknown; headers?: Record<string, unknown> };
    current = header ? parsed.headers?.[slotName] : parsed.secret;
  } catch {
    current = undefined;
  }
  if (typeof current !== "string") return false;
  deps.redact([current]);
  return secretValuesEqual(current, value);
}
