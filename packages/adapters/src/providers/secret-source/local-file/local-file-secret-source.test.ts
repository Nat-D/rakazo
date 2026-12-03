import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SecretSourceReadError } from "../../../secrets/sources/secret-sources.js";
import { readLocalFile } from "./local-file-secret-source.js";

const base = mkdtempSync(path.join(tmpdir(), "local-file-source-"));
const directory = path.join(base, "secrets");
const outside = path.join(base, "outside");
mkdirSync(path.join(directory, "agent-tokens"), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(directory, "lead.webhook-secret"), "fake-value-0123456789\n");
writeFileSync(path.join(directory, "agent-tokens", "lead"), "fake-token\n");
writeFileSync(path.join(directory, "huge"), Buffer.alloc(64 * 1024));
writeFileSync(path.join(outside, "stolen"), "outside-value");
symlinkSync(path.join(outside, "stolen"), path.join(directory, "link-file"));
symlinkSync(outside, path.join(directory, "link-dir"));
symlinkSync("lead.webhook-secret", path.join(directory, "link-inside"));
execFileSync("mkfifo", [path.join(directory, "pipe")]);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const transport = { kind: "local_file", directory } as const;
const read = (key: string, signal = new AbortController().signal) =>
  readLocalFile(transport, key, signal);
const reasonOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(SecretSourceReadError);
  return (error as SecretSourceReadError).reason;
};

describe("readLocalFile", () => {
  it("reads a file, also one level down and through a symlink that stays inside", async () => {
    expect(Buffer.from(await read("lead.webhook-secret")).toString()).toBe(
      "fake-value-0123456789\n",
    );
    expect(Buffer.from(await read("agent-tokens/lead")).toString()).toBe("fake-token\n");
    expect(Buffer.from(await read("link-inside")).toString()).toBe("fake-value-0123456789\n");
  });

  it("refuses anything that resolves outside the directory as not_found", async () => {
    for (const key of ["../outside/stolen", "/etc/passwd", "link-file", "link-dir/stolen"]) {
      expect(await reasonOf(read(key)), key).toBe("not_found");
    }
  });

  it("refuses a directory and a FIFO as not_regular", async () => {
    expect(await reasonOf(read("agent-tokens"))).toBe("not_regular");
    expect(await reasonOf(read("pipe"))).toBe("not_regular");
  });

  it("refuses a file over the cap and a missing file", async () => {
    expect(await reasonOf(read("huge"))).toBe("too_large");
    expect(await reasonOf(read("missing"))).toBe("not_found");
  });

  it("stops when aborted, and fails when the directory is missing", async () => {
    expect(await reasonOf(read("lead.webhook-secret", AbortSignal.abort()))).toBe("timeout");
    const gone = { kind: "local_file", directory: path.join(base, "gone") } as const;
    expect(await reasonOf(readLocalFile(gone, "x", new AbortController().signal))).toBe("failed");
  });
});
