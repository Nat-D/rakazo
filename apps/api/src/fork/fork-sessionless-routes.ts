/**
 * The fork's sessionless raw routes, spread into SESSIONLESS_ROUTES (docs/plans/focus-board.md,
 * "3. Hub status ingest"). None is an inbound delivery route, so the public inbound listener never
 * serves them. Each is mounted only while its feature is configured; the raw-routes test turns
 * them on with `stubForkRawRouteEnv`.
 */
export const FORK_SESSIONLESS_ROUTES = {
  "POST /api/v1/integrations/hub/events":
    "the hub's timestamped body signature made with HUB_OBSERVER_WEBHOOK_SECRET",
} as const satisfies Readonly<Record<string, string>>;
