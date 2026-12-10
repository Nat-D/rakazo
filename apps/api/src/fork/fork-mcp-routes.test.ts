import { call, implement } from "@orpc/server";
import { appContract } from "@rakazo/contracts";
import { expect, it } from "vitest";
import type { RouterContext } from "../routes/context.js";
import { forkRoutes } from "./fork-routes.js";

const actor = { spaceId: "s", userId: "u", email: "u@rakazo.test", isDeploymentOwner: false };
const authed = implement(appContract).$context<{ actor: typeof actor }>();
const ctx = { deps: {}, authed } as unknown as Pick<RouterContext, "deps" | "authed">;

it("reports the MCP client setup switch, off unless set to on", async () => {
  const clientSetup = (env: Record<string, string>) =>
    call(forkRoutes(ctx, env).forkMcp.clientSetup, undefined, { context: { actor } });
  await expect(clientSetup({})).resolves.toEqual({ enabled: false });
  await expect(clientSetup({ FORK_MCP_CLIENT_SETUP: "on" })).resolves.toEqual({ enabled: true });
});
