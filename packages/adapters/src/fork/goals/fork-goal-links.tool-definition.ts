import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  MAX_HUB_TASK_IDS,
  MAX_OFFICE_TASK_ID_LENGTH,
  MAX_OFFICE_TASK_URL_LENGTH,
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

/** Link parameters the fork adds to the upstream scratchpad tools, by tool name. */
export const GOAL_LINK_TOOL_PROPERTIES: Record<string, Record<string, unknown>> = {
  scratchpad_add: {
    hubTaskIds: hubTaskIdList(
      "Hub task ids like T-1234 that work on this item. Add them when you file hub tasks for it.",
    ),
    officeTaskId: officeTaskId(OFFICE_TASK),
    officeTaskUrl: officeTaskUrl("https link to that office task."),
  },
  scratchpad_update: {
    hubTaskIds: hubTaskIdList(
      "Hub task ids like T-1234 to link. Adds to the item's linked ids. Add them when you file hub tasks for it.",
    ),
    removeHubTaskIds: hubTaskIdList("Hub task ids to unlink."),
    officeTaskId: officeTaskId(`${OFFICE_TASK} An empty string clears it.`),
    officeTaskUrl: officeTaskUrl("https link to that office task. An empty string clears it."),
  },
};

/** A copy of the upstream tool with the link parameters added; the upstream object is not edited. */
export function withGoalLinkProperties(tool: ConnectorTool): ConnectorTool {
  const added = GOAL_LINK_TOOL_PROPERTIES[tool.name];
  if (!added) return tool;
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, ...added } } };
}
