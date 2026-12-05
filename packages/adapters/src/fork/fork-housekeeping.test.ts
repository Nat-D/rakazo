import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, onTestFinished } from "vitest";
import { createForkHousekeeping, createForkHubPushReader } from "./fork-housekeeping.js";

const TOKEN = "hubobs_fake-token-for-tests-only-000";
const ENV = {
  FORK_FOCUS_BOARD: "on",
  HUB_OBSERVER_URL: "https://hub.example.test",
  HUB_OBSERVER_TOKEN: TOKEN,
};
const deps = { prisma: {} as PrismaClient };

function captureLogs() {
  const sink = createTestSink();
  const previous = getLogger();
  installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
  onTestFinished(() => installLogger(previous));
  return sink;
}

describe("fork housekeeping", () => {
  it("adds nothing to the reconciler while the switch or the hub is unset", () => {
    expect(createForkHousekeeping(deps, {})).toBeUndefined();
    expect(createForkHousekeeping(deps, { ...ENV, FORK_FOCUS_BOARD: undefined })).toBeUndefined();
    expect(createForkHousekeeping(deps, { ...ENV, HUB_OBSERVER_URL: undefined })).toBeUndefined();
    expect(createForkHubPushReader(deps, ENV)).toBeNull();
  });

  it("adds the nudge sweep with the switch on, even without the hub", () => {
    const jobs = { enqueue: async () => undefined };
    expect(createForkHousekeeping({ ...deps, jobs }, { FORK_FOCUS_BOARD: "on" })).toBeTypeOf(
      "function",
    );
    expect(createForkHousekeeping({ ...deps, jobs }, {})).toBeUndefined();
  });

  it("adds the hub poll once the switch and the hub are set", () => {
    expect(createForkHousekeeping(deps, ENV)).toBeTypeOf("function");
  });

  it("logs a misconfigured hub by variable name, never the value", () => {
    const sink = captureLogs();
    const badToken = "hubagent_fake-write-token-for-tests-0";
    expect(createForkHousekeeping(deps, { ...ENV, HUB_OBSERVER_TOKEN: badToken })).toBeUndefined();
    const logged = JSON.stringify(sink.events);
    expect(logged).toContain("HUB_OBSERVER_TOKEN");
    expect(logged).not.toContain(badToken);
    expect(logged).not.toContain(TOKEN);
  });
});
