import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anonymousRequests, rawRoutes } from "../http/raw-routes.test-support.js";
import { INBOUND_DELIVERY_ROUTES, SESSIONLESS_ROUTES } from "../http/sessionless-routes.js";
import { stubForkRawRouteEnv } from "./fork-raw-routes.test-support.js";
import { forkHubEventRoutes } from "./hub-events-route.js";

describe("fork sessionless routes, with the hub configured", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reviews every route the hub push mounts, and each refuses a request without a signature", async () => {
    stubForkRawRouteEnv();
    const app = forkHubEventRoutes({ prisma: {} as PrismaClient });
    const routes = rawRoutes(app);
    expect(routes).toEqual(["POST /api/v1/integrations/hub/events"]);
    for (const route of routes) {
      expect(Object.keys(SESSIONLESS_ROUTES)).toContain(route);
      for (const request of anonymousRequests(route))
        expect((await app.request(request)).status).toBe(401);
    }
  });

  it("keeps the hub push off the inbound delivery routes the public listener serves", () => {
    expect(Object.keys(INBOUND_DELIVERY_ROUTES)).not.toContain(
      "POST /api/v1/integrations/hub/events",
    );
  });
});
