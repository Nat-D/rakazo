import { vi } from "vitest";

/**
 * Switches on every fork feature that mounts a raw route, for the raw-routes test. The hub is a
 * loopback port nothing listens on, so a background poll fails at once without leaving the host.
 */
export function stubForkRawRouteEnv(): void {
  vi.stubEnv("FORK_FOCUS_BOARD", "on");
  vi.stubEnv("HUB_OBSERVER_URL", "http://127.0.0.1:9");
  vi.stubEnv("HUB_OBSERVER_TOKEN", "hubobs_raw-routes-fake-token-000000");
  vi.stubEnv("HUB_OBSERVER_WEBHOOK_SECRET", "raw-routes-fake-webhook-secret-000000");
}
