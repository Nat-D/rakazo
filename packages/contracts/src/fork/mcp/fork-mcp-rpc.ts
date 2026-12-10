import { oc } from "@orpc/contract";
import * as z from "zod";

/** Whether the server's MCP client ID setup switch is on, so the approval card can ask for one. */
export const forkMcpRpc = {
  forkMcp: {
    clientSetup: oc.output(z.object({ enabled: z.boolean() })),
  },
};
