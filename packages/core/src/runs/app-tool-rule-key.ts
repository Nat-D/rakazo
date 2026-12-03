import { humanizeToolName } from "../messages/events.js";
import type { ActionApprovalRule } from "./action-approval.js";

/**
 * Rule keys for one app action on one connected account, and how rule lists label them.
 * Split out of action-approval.ts; re-exported from there.
 */
export const APP_TOOL_RULE_PREFIX = "app-tool/";

export function appToolApprovalKey(route?: {
  connectionId?: string;
  connectorId: string;
  resourceId?: string;
  toolName: string;
}): string | undefined {
  if (!route?.connectionId || !route.resourceId) return undefined;
  return (
    APP_TOOL_RULE_PREFIX + JSON.stringify([route.connectorId, route.resourceId, route.toolName])
  );
}

export function connectorToolApprovalIdentity(
  name: string,
  route?: Parameters<typeof appToolApprovalKey>[0],
) {
  const approvalName = route?.connectionId ? route.toolName : name;
  const aliases = approvalName === name ? [] : [name];
  const appKey = appToolApprovalKey(route);
  if (appKey) aliases.push(appKey);
  return { name: approvalName, aliases };
}

/** A site reads as itself; a tool, app or older category by its name. */
export function approvalRuleLabel(rule: ActionApprovalRule): string {
  if (rule.matchKind === "site") return rule.matchValue;
  if (rule.matchKind === "tool" && rule.matchValue.startsWith(APP_TOOL_RULE_PREFIX)) {
    try {
      const parts: unknown = JSON.parse(rule.matchValue.slice(APP_TOOL_RULE_PREFIX.length));
      if (Array.isArray(parts) && typeof parts[1] === "string" && typeof parts[2] === "string") {
        return `${humanizeToolName(parts[1])} · ${humanizeToolName(parts[2])}`;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return humanizeToolName(rule.matchValue);
}
