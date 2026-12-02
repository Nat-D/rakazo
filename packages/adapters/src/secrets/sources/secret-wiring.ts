import type { SecretStore } from "@rakazo/adapter-kit";
import type { SecretRef, SecretRefUse } from "@rakazo/contracts";
import { SecretRefSchema } from "@rakazo/contracts";
import type { SecretRefValueRefusal } from "@rakazo/core/node/secret-ref-value";
import { checkSecretRefValue } from "@rakazo/core/node/secret-ref-value";
import type { PrismaClient } from "@rakazo/db";
import { claimSecretRead, recordSecurityEvent } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ResolveHostname } from "../../network/network-address.js";
import type { FleetRun } from "../../tools/fleet-tools.js";
import type { SecretSourceConfig, SecretSources } from "./secret-sources.js";
import { SecretSourceReadError, sourceAllowsUse } from "./secret-sources.js";

export const SECRET_WIRING_TOOL_NAMES = [
  "set_child_webhook_secret",
  "wire_child_mcp_server",
] as const;
export type SecretWiringToolName = (typeof SECRET_WIRING_TOOL_NAMES)[number];

export function isSecretWiringTool(name: string): name is SecretWiringToolName {
  return (SECRET_WIRING_TOOL_NAMES as readonly string[]).includes(name);
}

export type SecretWiringDeps = {
  prisma: PrismaClient;
  secretStore: SecretStore;
  /** Absent when the deployment declares no sources: the kill switch. */
  secretSources: SecretSources | undefined;
  resolveHostname?: ResolveHostname;
  mcpAllowPrivateEndpoint: boolean;
  /** Adds values to the run's secret filter, as soon as they are read. */
  redact: (values: string[]) => void;
  signal: AbortSignal;
};

export type SecretWiringRun = FleetRun & {
  /** Owner-started, with a card that does not expire: someone is there to answer. */
  watched: boolean;
  /** A run_subagent helper made this call. */
  helper: boolean;
};

/** Why a wiring was refused, as a fixed code the bot, the audit log and the card share. */
export type SecretWiringRefusal =
  | "helper_call"
  | "feature_off"
  | "management_off"
  | "run_not_watched"
  | "source_unavailable"
  | "target_unavailable"
  | "target_out_of_scope"
  | "use_not_allowed"
  | "origin_not_allowed"
  | "endpoint_refused"
  | "name_taken"
  | "git_deliveries"
  | "target_changed"
  | "pending_card"
  | "rate_limit"
  | "audit_unavailable"
  | "read_failed"
  | "value_changed"
  | "invalid_request"
  | SecretRefValueRefusal;

export type Refused = { ok: false; reason: SecretWiringRefusal; message: string };

const MESSAGES: Record<Exclude<SecretWiringRefusal, "invalid_request">, string> = {
  helper_call: "Helpers cannot wire secrets. Do it yourself.",
  feature_off: "Secret references are turned off on this server.",
  management_off: "Bot management is off for this bot.",
  run_not_watched:
    "This needs a chat the owner started and is in. It cannot run from a routine or a message.",
  source_unavailable: "That secret source does not exist or does not allow you to use it.",
  target_unavailable: "That bot is not available. Call list_fleet for ids.",
  target_out_of_scope:
    "You can wire secrets only into bots you created yourself or that the source lists, never into yourself.",
  use_not_allowed: "That secret source does not allow this use.",
  origin_not_allowed: "That secret source does not allow sending its values to this endpoint.",
  endpoint_refused: "That endpoint is not allowed on this server.",
  name_taken:
    "An MCP server with this name already exists. Pick another name, or ask the owner to remove it.",
  git_deliveries:
    "That bot has a routine started by Git deliveries, and its webhook key also signs them. Replacing the key would break them, so nothing was changed. The owner can rotate the key in the bot's settings and update the Git webhook.",
  target_changed: "That bot changed since the owner approved. Ask again.",
  pending_card: "A card for this is already waiting for the owner. Wait for their answer.",
  rate_limit: "Too many secret reads recently. Try again later.",
  audit_unavailable: "The audit log could not be written, so nothing was read.",
  read_failed: "Could not read the reference.",
  value_changed: "The value changed since the owner approved, so nothing was written. Ask again.",
  too_short:
    "The value is shorter than 32 bytes, so it was refused. The secret must first be rotated to a longer one where it was issued.",
  too_large: "The value is larger than 16 KiB, so it was refused.",
  bad_bytes: "The value has spaces or characters that are not printable, so it was refused.",
  low_variety: "The value has too few different characters, so it was refused.",
};

/** What a card that failed at apply says, from a fixed list: never a value or remote output. */
export function applyFailureText(reason: SecretWiringRefusal): string {
  switch (reason) {
    case "feature_off":
      return "Secret references are turned off on this server.";
    case "value_changed":
      return "The value changed since you approved.";
    case "read_failed":
    case "rate_limit":
      return "Could not read the reference.";
    case "audit_unavailable":
      return "The audit log could not be written.";
    case "target_changed":
    case "target_unavailable":
    case "name_taken":
    case "git_deliveries":
      return "The bot changed since you approved.";
    default:
      return "The source no longer allows this.";
  }
}

export function isRefused(value: object): value is Refused {
  return "ok" in value && value.ok === false && "reason" in value;
}

export function refused(reason: SecretWiringRefusal, message?: string): Refused {
  return {
    ok: false,
    reason,
    message: message ?? (reason === "invalid_request" ? "Invalid request." : MESSAGES[reason]),
  };
}

export type WiringTarget = {
  id: string;
  name: string;
  webhookSecretId: string | null;
};

export type WiringAudit = {
  tool: SecretWiringToolName;
  phase: "preview" | "apply";
  targetBotId?: string;
  sourceName?: string;
  refKey?: string;
};

/** Best effort: nothing was read, so a lost row hides nothing. */
export async function auditRefusal(run: SecretWiringRun, audit: WiringAudit, refusal: Refused) {
  await recordSecurityEvent({
    type: "secret_ref.refused",
    userId: run.userId,
    spaceId: run.spaceId,
    metadata: {
      actorBotId: run.botId,
      runId: run.runId,
      targetBotId: audit.targetBotId,
      sourceName: audit.sourceName,
      refKey: audit.refKey,
      tool: audit.tool,
      phase: audit.phase,
      reason: refusal.reason,
    },
  });
}

/**
 * Every rule of who may wire what, in a fixed order and before anything is read: a helper is
 * refused first, then the kill switch, then the caller's switch and the run, then the source and
 * the target. Re-run unchanged at apply, against the sources as configured now.
 */
export async function checkSecretWiring(
  deps: Pick<SecretWiringDeps, "prisma" | "secretSources">,
  run: SecretWiringRun,
  input: { targetBotId: string; ref: SecretRef; use: SecretRefUse; origin?: string },
): Promise<{ ok: true; source: SecretSourceConfig; target: WiringTarget } | Refused> {
  if (run.helper) return refused("helper_call");
  if (!deps.secretSources) return refused("feature_off");
  const caller = await deps.prisma.bot.findUnique({
    where: { id: run.botId },
    select: { fleetManagement: true },
  });
  if (!caller?.fleetManagement) return refused("management_off");
  if (!run.watched) return refused("run_not_watched");
  const source = deps.secretSources.get(input.ref.source);
  // Another member's source, or one for another Space, reads as one that does not exist.
  if (!source || source.userId !== run.userId || source.spaceId !== run.spaceId)
    return refused("source_unavailable");
  if (!source.allowedBots.includes(run.botId)) return refused("source_unavailable");
  const target = await deps.prisma.bot.findFirst({
    where: { id: input.targetBotId, spaceId: run.spaceId, archivedAt: null },
    select: { id: true, name: true, userId: true, parentBotId: true, webhookSecretId: true },
  });
  if (!target || target.userId !== run.userId) return refused("target_unavailable");
  if (
    target.id === run.botId ||
    (target.parentBotId !== run.botId && !source.allowedTargets.includes(target.id))
  )
    return refused("target_out_of_scope");
  if (!sourceAllowsUse(source, input.use)) return refused("use_not_allowed");
  if (input.use === "mcp_credential" && !source.allowedOrigins.includes(input.origin ?? ""))
    return refused("origin_not_allowed");
  return {
    ok: true,
    source,
    target: { id: target.id, name: target.name, webhookSecretId: target.webhookSecretId },
  };
}

/** One card per caller, target and slot may wait at a time. */
export async function pendingWiringCard(
  prisma: PrismaClient,
  run: SecretWiringRun,
  tool: SecretWiringToolName,
  targetBotId: string,
  slot: string,
): Promise<boolean> {
  const pending = await prisma.externalEffect.findFirst({
    where: {
      spaceId: run.spaceId,
      kind: tool,
      status: "intended",
      run: { botId: run.botId, status: "waiting_input" },
      AND: [
        { request: { path: ["botId"], equals: targetBotId } },
        { request: { path: ["slot"], equals: slot } },
      ],
    },
    select: { id: true },
  });
  return Boolean(pending);
}

export type ReadValue = { ok: true; value: string; length: number; fingerprint: string };

/**
 * Read one reference: a committed, counted audit row first (or no read at all), then the read,
 * then the strength check. The value joins the run's secret filter at once. A refused value
 * yields only its reason: no length, no fingerprint.
 */
export async function readSecretRef(
  deps: SecretWiringDeps,
  run: SecretWiringRun,
  input: {
    source: SecretSourceConfig;
    ref: SecretRef;
    targetBotId: string;
    slotName: string;
    phase: "preview" | "apply";
  },
): Promise<ReadValue | Refused> {
  const sources = deps.secretSources;
  if (!sources) return refused("feature_off");
  const claim = {
    userId: run.userId,
    spaceId: run.spaceId,
    actorBotId: run.botId,
    targetBotId: input.targetBotId,
    runId: run.runId,
    sourceName: input.source.name,
    refKey: input.ref.key,
    slotName: input.slotName,
    phase: input.phase,
  };
  try {
    const claimed = await claimSecretRead(deps.prisma, claim);
    if (!claimed.ok) return refused("rate_limit");
  } catch (error) {
    getLogger().error("secret_source.claim_failed", error);
    return refused("audit_unavailable");
  }
  const result = (metadata: Record<string, string | number>) =>
    recordSecurityEvent({
      type: "secret_source.read",
      userId: run.userId,
      spaceId: run.spaceId,
      metadata: {
        actorBotId: run.botId,
        targetBotId: input.targetBotId,
        runId: run.runId,
        sourceName: input.source.name,
        refKey: input.ref.key,
        slotName: input.slotName,
        phase: input.phase,
        ...metadata,
      },
    });
  let raw: Uint8Array;
  try {
    raw = await sources.read(input.source, input.ref.key, deps.signal);
  } catch (error) {
    const reason = error instanceof SecretSourceReadError ? error.reason : "failed";
    await result({
      outcome: reason === "host_key_mismatch" ? "host_key_mismatch" : "failed",
      reason,
    });
    return refused("read_failed");
  }
  const bytes = raw.byteLength;
  const checked = checkSecretRefValue(raw);
  raw.fill(0);
  if (!checked.ok) {
    await result({ outcome: "refused", reason: checked.reason });
    return refused(checked.reason);
  }
  deps.redact([checked.value]);
  await result({ outcome: "ok", bytes, length: checked.length, fingerprint: checked.fingerprint });
  return checked;
}

export function parseSecretRef(value: unknown): SecretRef | undefined {
  const parsed = SecretRefSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Names reach the card as one line. */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
