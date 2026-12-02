import { approvalCardExpires, BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { appendEventInTransaction, changeMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type {
  SecretWiringDeps,
  SecretWiringRun,
  SecretWiringToolName,
} from "../../secrets/sources/secret-wiring.js";
import { applyFailureText, isRefused } from "../../secrets/sources/secret-wiring.js";
import type { WiringPrepared } from "../../secrets/sources/secret-wiring-tools.js";
import {
  applySecretWiring,
  prepareSecretWiring,
} from "../../secrets/sources/secret-wiring-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { addRunSecrets } from "../assembly/run-context.js";
import { isSubagentToolExecution } from "../lifecycle/run-effects.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

function wiringScope(
  ctx: RunContext,
  executionId: string,
): { deps: SecretWiringDeps; run: SecretWiringRun } {
  const { deps } = ctx;
  return {
    deps: {
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      secretSources: deps.secretSources,
      resolveHostname: deps.secretHttp?.resolveHostname,
      mcpAllowPrivateEndpoint: deps.mcpAllowPrivateEndpoint === true,
      redact: (values) => addRunSecrets(ctx, values),
      signal: ctx.context.signal,
    },
    run: {
      ...ctx.fleetRun,
      watched: ctx.source.ownerStartedRun && !approvalCardExpires(ctx.run.trigger),
      helper: isSubagentToolExecution(executionId) || ctx.run.trigger === BACKGROUND_HELPER_TRIGGER,
    },
  };
}

/** Before the card: every check, then the one preview read. Nothing is written. */
export async function prepareSecretWiringRequest(
  ctx: RunContext,
  name: SecretWiringToolName,
  args: Record<string, unknown>,
  executionId: string,
): Promise<WiringPrepared | { error: string }> {
  const { deps, run } = wiringScope(ctx, executionId);
  const prepared = await prepareSecretWiring(deps, run, name, args);
  return prepared.ok ? prepared : refusal(`secret_wiring_${prepared.reason}`, prepared.message);
}

async function applyWiring(ctx: RunContext, call: ToolCall) {
  const name = call.name as SecretWiringToolName;
  // Only the owner's Allow runs these: never a policy pass, and never without the claimed effect.
  if (call.nextApprovedTool !== name || call.bypassApproval || !call.claimedEffect || !call.applied)
    return call.finish(refusal("secret_wiring_not_approved", "This needs the owner's approval."));
  const { deps, run } = wiringScope(ctx, call.executionId);
  const result = await applySecretWiring(deps, run, name, call.args, ctx.context);
  if (isRefused(result)) {
    await noteCardFailure(ctx, call.applied.effect.id, applyFailureText(result.reason));
    return call.finish(refusal(`secret_wiring_${result.reason}`, result.message));
  }
  return call.finish(result);
}

/** Says on the approved card why nothing was applied, so the owner sees it where they approved. */
async function noteCardFailure(ctx: RunContext, effectId: string, text: string) {
  const { deps, run } = ctx;
  try {
    const committed = await deps.prisma.$transaction(async (tx) => {
      const message = await tx.message.findFirst({
        where: {
          threadId: run.threadId,
          blocks: { array_contains: [{ kind: "ask", approvalEffectId: effectId }] },
        },
        select: { id: true, blocks: true },
      });
      if (!message) return null;
      const next = changeMessageBlocks(message, (block) =>
        block.kind === "ask" && block.approvalEffectId === effectId
          ? { ...block, detail: `${block.detail ? `${block.detail}\n\n` : ""}Not applied: ${text}` }
          : block,
      );
      if (!next) return null;
      await tx.message.update({ where: { id: message.id }, data: { blocks: next.stored } });
      return appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: ctx.bot.id,
        type: "thread.message.updated",
        payload: { messageId: message.id, role: "bot", blocks: next.blocks },
      });
    });
    if (committed) await deps.events.notify(run.threadId, committed.seq);
  } catch (error) {
    // The refusal already reaches the bot; a card left without the reason must not hide it.
    getLogger().error("secret wiring card failure note", error);
  }
}

export const secretWiringTools: ToolHandlers = {
  set_child_webhook_secret: applyWiring,
  wire_child_mcp_server: applyWiring,
};
