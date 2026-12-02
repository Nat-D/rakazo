import { describe, expect, it } from "vitest";
import { isSecretRefKey, SecretRefSchema } from "./secret-refs.js";

describe("isSecretRefKey", () => {
  it("takes a file name or dir/name", () => {
    expect(isSecretRefKey("lead-one.webhook-secret")).toBe(true);
    expect(isSecretRefKey("agent-tokens/lead-one")).toBe(true);
  });

  it("refuses parent and current directory segments, absolute paths, NUL and odd characters", () => {
    for (const key of [
      "..",
      "../etc/passwd",
      "agent-tokens/..",
      "./lead",
      "/etc/passwd",
      "lead\u0000",
      "a/b/c",
      "lead one",
      "lead;rm",
      "",
      "agent-tokens/",
    ]) {
      expect(isSecretRefKey(key), JSON.stringify(key)).toBe(false);
    }
  });
});

describe("SecretRefSchema", () => {
  it("takes only a source name and a key", () => {
    expect(SecretRefSchema.safeParse({ source: "hub", key: "lead" }).success).toBe(true);
    expect(SecretRefSchema.safeParse({ source: "Hub", key: "lead" }).success).toBe(false);
    expect(SecretRefSchema.safeParse({ source: "hub", key: "lead", value: "x" }).success).toBe(
      false,
    );
  });
});
