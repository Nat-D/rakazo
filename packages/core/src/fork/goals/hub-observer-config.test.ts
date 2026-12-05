import { describe, expect, it } from "vitest";
import { readHubObserverConfig } from "./hub-observer-config.js";

const TOKEN = "hubobs_fake-token-for-tests-only-000";
const SECRET = "fake-webhook-secret-for-tests-0000000";
const ON = {
  FORK_FOCUS_BOARD: "on",
  HUB_OBSERVER_URL: "https://hub.example.test:8443",
  HUB_OBSERVER_TOKEN: TOKEN,
};

describe("readHubObserverConfig", () => {
  it("is off without the Focus board switch, even with every hub variable set", () => {
    expect(
      readHubObserverConfig({
        ...ON,
        FORK_FOCUS_BOARD: undefined,
        HUB_OBSERVER_WEBHOOK_SECRET: SECRET,
      }),
    ).toEqual({ enabled: false, problem: null });
  });

  it("is off, quietly, while the URL or token is unset", () => {
    expect(readHubObserverConfig({ ...ON, HUB_OBSERVER_TOKEN: undefined })).toEqual({
      enabled: false,
      problem: null,
    });
    expect(readHubObserverConfig({ ...ON, HUB_OBSERVER_URL: " " })).toEqual({
      enabled: false,
      problem: null,
    });
  });

  it("is on with the URL and token, and push only with a secret", () => {
    expect(readHubObserverConfig(ON)).toEqual({
      enabled: true,
      config: { origin: "https://hub.example.test:8443", token: TOKEN, webhookSecret: null },
    });
    const pushed = readHubObserverConfig({ ...ON, HUB_OBSERVER_WEBHOOK_SECRET: SECRET });
    expect(pushed.enabled && pushed.config.webhookSecret).toBe(SECRET);
  });

  it("refuses plain http off loopback, a path, and a token that is not an observer token", () => {
    for (const env of [
      { ...ON, HUB_OBSERVER_URL: "http://hub.example.test" },
      { ...ON, HUB_OBSERVER_URL: "https://hub.example.test/api" },
      { ...ON, HUB_OBSERVER_URL: "https://user:pw@hub.example.test" },
      { ...ON, HUB_OBSERVER_TOKEN: "hubagent_fake-token-for-tests-only-000" },
      { ...ON, HUB_OBSERVER_WEBHOOK_SECRET: "short" },
    ]) {
      const result = readHubObserverConfig(env);
      expect(result.enabled).toBe(false);
      expect(result.enabled ? null : result.problem).toMatch(/^HUB_OBSERVER_/);
    }
  });

  it("names the variable in a problem, never its value", () => {
    const result = readHubObserverConfig({ ...ON, HUB_OBSERVER_TOKEN: "not-an-observer-token-x" });
    expect(JSON.stringify(result)).not.toContain("not-an-observer-token-x");
  });
});
