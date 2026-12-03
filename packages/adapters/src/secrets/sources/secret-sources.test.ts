import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadSecretSources } from "./secret-sources.js";

const dir = mkdtempSync(path.join(tmpdir(), "secret-sources-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const source = {
  name: "hub",
  userId: "user-1",
  spaceId: "space-1",
  transport: {
    kind: "ssh_file",
    host: "hub.example.test",
    user: "rakazo-reader",
    hostKeySha256: `SHA256:${"a".repeat(43)}`,
    privateKeyFile: "/etc/rakazo/hub-reader",
  },
  allowedUses: ["webhook_secret"],
};

function file(name: string, content: unknown) {
  const at = path.join(dir, name);
  writeFileSync(at, typeof content === "string" ? content : JSON.stringify(content));
  return at;
}

describe("loadSecretSources", () => {
  const sink = createTestSink();
  beforeEach(() => {
    sink.events.length = 0;
    installLogger(createLogger({ service: "test", sinks: [sink] }));
  });

  it("is off when no file is named", () => {
    expect(loadSecretSources(undefined)).toBeUndefined();
    expect(loadSecretSources(" ")).toBeUndefined();
  });

  it("reads sources that allow no bot, target or origin unless they say so", () => {
    const sources = loadSecretSources(file("ok.json", { sources: [source] }));
    expect(sources?.get("hub")).toMatchObject({
      transport: { port: 22 },
      allowedBots: [],
      allowedTargets: [],
      allowedOrigins: [],
    });
    expect(sources?.get("other")).toBeUndefined();
  });

  it("reads a local_file source, and warns about a directory others can write to", () => {
    const safe = mkdtempSync(path.join(dir, "safe-"));
    const open = mkdtempSync(path.join(dir, "open-"));
    chmodSync(safe, 0o750);
    chmodSync(open, 0o777);
    const local = (directory: string) => ({
      ...source,
      transport: { kind: "local_file", directory },
    });
    const at = file("local.json", { sources: [local(safe), { ...local(open), name: "open" }] });
    expect(loadSecretSources(at)?.get("hub")?.transport).toEqual({
      kind: "local_file",
      directory: safe,
    });
    expect(sink.events.map((event) => event.message)).toEqual([
      "secret_sources.directory_writable",
    ]);
  });

  it("turns the feature off, and says why, for a file it cannot use", () => {
    for (const [name, content] of [
      ["missing.json", undefined],
      ["broken.json", "{"],
      ["duplicate.json", { sources: [source, source] }],
      [
        "origin.json",
        { sources: [{ ...source, allowedOrigins: ["https://hub.example.test/mcp"] }] },
      ],
      [
        "pin.json",
        { sources: [{ ...source, transport: { ...source.transport, hostKeySha256: "x" } }] },
      ],
      [
        "relative-dir.json",
        { sources: [{ ...source, transport: { kind: "local_file", directory: "secrets" } }] },
      ],
      [
        "mixed-kind.json",
        { sources: [{ ...source, transport: { kind: "local_file", directory: "/x", host: "h" } }] },
      ],
      [
        "relative.json",
        { sources: [{ ...source, transport: { ...source.transport, privateKeyFile: "key" } }] },
      ],
    ] as const) {
      const at = content === undefined ? path.join(dir, name) : file(name, content);
      expect(loadSecretSources(at), name).toBeUndefined();
    }
    expect(sink.events.map((event) => event.message)).toEqual([
      "secret_sources.unreadable",
      "secret_sources.unreadable",
      ...Array(6).fill("secret_sources.invalid"),
    ]);
  });
});
