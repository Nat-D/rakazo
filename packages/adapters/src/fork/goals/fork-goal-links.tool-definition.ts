import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  MAX_HUB_TASK_IDS,
  MAX_OFFICE_TASK_ID_LENGTH,
  MAX_OFFICE_TASK_URL_LENGTH,
  MAX_WAITING_ON_NAT_LENGTH,
} from "@rakazo/core/fork";

const hubTaskIdList = (description: string) => ({
  type: "array",
  items: { type: "string" },
  maxItems: MAX_HUB_TASK_IDS,
  description,
});

const officeTaskUrl = (description: string) => ({
  type: "string",
  maxLength: MAX_OFFICE_TASK_URL_LENGTH,
  description,
});

const officeTaskId = (description: string) => ({
  type: "string",
  maxLength: MAX_OFFICE_TASK_ID_LENGTH,
  description,
});

const OFFICE_TASK =
  "Connext Office task id, when the item comes from one. Read that task for the full requirement before working.";

const waitingOnNat = (description: string) => ({
  type: "string",
  maxLength: MAX_WAITING_ON_NAT_LENGTH,
  description,
});

const WAITING_ON_NAT =
  "Set when the item cannot move until Nat, your owner, decides something: a short reason saying what you need from Nat. The item stays open and shows Nat it needs them; it is never nudged. Use status parked instead when the work is on hold (not now).";

/** Link parameters the fork adds to the upstream scratchpad tools, by tool name. */
export const GOAL_LINK_TOOL_PROPERTIES: Record<string, Record<string, unknown>> = {
  scratchpad_add: {
    hubTaskIds: hubTaskIdList(
      "Hub task ids like T-1234 that work on this item. Add them when you file hub tasks for it.",
    ),
    officeTaskId: officeTaskId(OFFICE_TASK),
    officeTaskUrl: officeTaskUrl("https link to that office task."),
    waitingOnNat: waitingOnNat(WAITING_ON_NAT),
  },
  scratchpad_update: {
    hubTaskIds: hubTaskIdList(
      "Hub task ids like T-1234 to link. Adds to the item's linked ids. Add them when you file hub tasks for it.",
    ),
    removeHubTaskIds: hubTaskIdList("Hub task ids to unlink."),
    officeTaskId: officeTaskId(`${OFFICE_TASK} An empty string clears it.`),
    officeTaskUrl: officeTaskUrl("https link to that office task. An empty string clears it."),
    waitingOnNat: waitingOnNat(
      `${WAITING_ON_NAT} Replaces the reason; an empty string clears it once Nat has decided.`,
    ),
  },
};

/** A copy of the upstream tool with the link parameters added; the upstream object is not edited. */
export function withGoalLinkProperties(tool: ConnectorTool): ConnectorTool {
  const added = GOAL_LINK_TOOL_PROPERTIES[tool.name];
  if (!added) return tool;
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, ...added } } };
}
