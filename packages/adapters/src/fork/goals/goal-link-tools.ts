import type { GoalLinkChange, GoalLinks } from "@rakazo/core/fork";
import { applyGoalLinkChange, goalLinkChangeIsEmpty, parseGoalLinkArgs } from "@rakazo/core/fork";
import type { PrismaClient } from "@rakazo/db";
import type { StoredGoalLinks } from "@rakazo/db/fork";
import { readGoalLinks, saveGoalLinks } from "@rakazo/db/fork";
import { getLogger } from "@rakazo/logging";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall, ToolHandler } from "../../runs/tools/run-tool-gate.js";
import { mapScratchpadItem } from "../../tasks/scratchpad-tools.js";
import { goalsChanged } from "./goal-signals.js";

const LINKS_NOT_SAVED =
  "The item was saved, but its links were not. Call scratchpad_update with them again.";

type Scope = {
  prisma: PrismaClient;
  events: RunContext["deps"]["events"];
  spaceId: string;
  botId: string;
  runId: string;
};
type ItemResult = { item: { id: string } & Record<string, unknown> };

const scopeOf = (ctx: RunContext): Scope => ({
  prisma: ctx.deps.prisma,
  events: ctx.deps.events,
  spaceId: ctx.run.spaceId,
  botId: ctx.bot.id,
  runId: ctx.run.id,
});

function isItemResult(result: unknown): result is ItemResult {
  const item = (result as { item?: unknown } | null)?.item;
  return (
    typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string"
  );
}

/** What the bot reads back: only the links that are set. */
function visibleLinks(links: GoalLinks | undefined): Partial<GoalLinks> | undefined {
  if (!links) return undefined;
  const shown: Partial<GoalLinks> = {
    ...(links.hubTaskIds.length ? { hubTaskIds: links.hubTaskIds } : {}),
    ...(links.officeTaskId ? { officeTaskId: links.officeTaskId } : {}),
    ...(links.officeTaskUrl ? { officeTaskUrl: links.officeTaskUrl } : {}),
    ...(links.waitingOnNat
      ? { waitingOnNat: links.waitingOnNat, waitingOnNatSince: links.waitingOnNatSince }
      : {}),
  };
  return Object.keys(shown).length ? shown : undefined;
}

function withLinks<T extends ItemResult["item"]>(item: T, links: GoalLinks | undefined) {
  const shown = visibleLinks(links);
  return shown ? { ...item, links: shown } : item;
}

/** The same call with other arguments, and whose result passes through `finish` first. */
function delegatedCall(
  call: ToolCall,
  args: Record<string, unknown>,
  finish: (result: unknown) => Promise<unknown>,
): ToolCall {
  return new Proxy(call, {
    get: (target, key) =>
      key === "args" ? args : key === "finish" ? finish : Reflect.get(target, key, target),
  });
}

/**
 * Upserts the item's link row once the upstream write succeeded: the merged links and this run.
 * A failure keeps the item, and the result says the links were not saved so the bot can retry.
 */
async function saveAfterWrite(scope: Scope, result: unknown, next: GoalLinks): Promise<unknown> {
  if (!isItemResult(result)) return result;
  try {
    const saved = await saveGoalLinks(scope.prisma, {
      itemId: result.item.id,
      spaceId: scope.spaceId,
      botId: scope.botId,
      links: next,
      lastRunId: scope.runId,
    });
    goalsChanged(scope.events, scope.spaceId);
    return { ...result, item: withLinks(result.item, saved) };
  } catch (error) {
    getLogger().warn("goal links not saved", { error, itemId: result.item.id });
    return { ...result, linksError: LINKS_NOT_SAVED };
  }
}

async function currentLinks(scope: Scope, itemId: string): Promise<StoredGoalLinks | null> {
  const links = await readGoalLinks(scope.prisma, scope, [itemId]);
  return links.get(itemId) ?? null;
}

export function wrapScratchpadAdd(upstream: ToolHandler): ToolHandler {
  return async (ctx, call) => {
    const parsed = parseGoalLinkArgs(call.args, "add");
    if ("error" in parsed) return call.finish({ error: parsed.error });
    const next = applyGoalLinkChange(null, parsed.change);
    if ("error" in next) return call.finish({ error: next.error });
    const scope = scopeOf(ctx);
    return upstream(
      ctx,
      delegatedCall(call, parsed.rest, async (result) =>
        call.finish(await saveAfterWrite(scope, result, next.value)),
      ),
    );
  };
}

const ITEM_FIELDS = ["title", "status", "notes"] as const;

export function wrapScratchpadUpdate(upstream: ToolHandler): ToolHandler {
  return async (ctx, call) => {
    const parsed = parseGoalLinkArgs(call.args, "update");
    if ("error" in parsed) return call.finish({ error: parsed.error });
    const scope = scopeOf(ctx);
    const itemId = String(parsed.rest.itemId ?? "").trim();
    const next = await nextLinks(scope, itemId, parsed.change);
    if ("error" in next) return call.finish({ error: next.error });
    const linksOnly =
      !goalLinkChangeIsEmpty(parsed.change) &&
      ITEM_FIELDS.every((field) => parsed.rest[field] === undefined);
    // Upstream refuses an update with nothing of its own to change.
    if (linksOnly) return call.finish(await updateLinksOnly(scope, itemId, next.value));
    return upstream(
      ctx,
      delegatedCall(call, parsed.rest, async (result) =>
        call.finish(await saveAfterWrite(scope, result, next.value)),
      ),
    );
  };
}

async function nextLinks(scope: Scope, itemId: string, change: GoalLinkChange) {
  if (!itemId) return applyGoalLinkChange(null, change);
  return applyGoalLinkChange(await currentLinks(scope, itemId), change);
}

async function updateLinksOnly(scope: Scope, itemId: string, next: GoalLinks) {
  if (!itemId) return { error: "itemId is required." };
  const row = await scope.prisma.scratchpadItem.findFirst({
    where: { id: itemId, spaceId: scope.spaceId, botId: scope.botId },
  });
  if (!row) return { error: "Scratchpad item not found." };
  return saveAfterWrite(scope, { item: mapScratchpadItem(row) }, next);
}

/** Adds each listed item's links to the upstream list result. */
export function wrapScratchpadList(upstream: ToolHandler): ToolHandler {
  return async (ctx, call) => {
    const result = await upstream(ctx, call);
    if (typeof result !== "object" || result === null) return result;
    const items = (result as { items?: unknown }).items;
    if (!Array.isArray(items)) return result;
    const listed = items as ItemResult["item"][];
    const links = await readGoalLinks(
      ctx.deps.prisma,
      { spaceId: ctx.run.spaceId, botId: ctx.bot.id },
      listed.map((item) => item.id),
    );
    return { ...result, items: listed.map((item) => withLinks(item, links.get(item.id))) };
  };
}
