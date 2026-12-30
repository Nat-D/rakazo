import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containerCreateOptions } from "../computer-spec.js";
import { FORK_COMPUTER_MEMORY_DEFAULT_ENV } from "./fork-computer-memory.js";

const KEYS = ["RAKAZO_COMPUTER_MEMORY", FORK_COMPUTER_MEMORY_DEFAULT_ENV] as const;
const GIB = 1024 ** 3;

/** The Environment= assignments of the self-host's checked-in drop-in, as systemd would set them. */
function selfHostDropInEnv(): Record<string, string> {
  const text = readFileSync(
    new URL(
      "../../../../../scripts/self-host/systemd/rakazo.service.d/20-computer-memory.conf",
      import.meta.url,
    ),
    "utf8",
  );
  const env: Record<string, string> = {};
  for (const [, name, value] of text.matchAll(/^Environment=(\w+)=(\S*)$/gm)) {
    env[name as string] = value as string;
  }
  return env;
}

const createInput = {
  name: "rakazo-bot-x",
  image: "rakazo/computer:local",
  botId: "bot-x",
  spaceId: "ws",
  homePath: "/var/rakazo/homes/bot-x",
};

describe("fork: self-host computer memory default", () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const k of KEYS) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("gives a new computer 4 GiB with swap off when the unit loads a blank .env value", () => {
    Object.assign(process.env, selfHostDropInEnv());
    // EnvironmentFile=.env: systemd puts the present-but-blank key in the process environment,
    // overriding any Environment= of the same name.
    process.env.RAKAZO_COMPUTER_MEMORY = "";
    const { HostConfig } = containerCreateOptions(createInput);
    expect(HostConfig.Memory).toBe(4294967296);
    expect(HostConfig.MemorySwap).toBe(4294967296);
  });

  it("gives a new computer 4 GiB with swap off when the supervisor reads a blank .env value", () => {
    Object.assign(process.env, selfHostDropInEnv());
    const dir = mkdtempSync(path.join(tmpdir(), "fork-computer-memory-"));
    const cwd = process.cwd();
    try {
      writeFileSync(path.join(dir, ".env"), "RAKAZO_COMPUTER_MEMORY=\n");
      process.chdir(dir);
      loadRootEnv({ allowInTests: true });
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
    expect(process.env.RAKAZO_COMPUTER_MEMORY).toBe("");
    const { HostConfig } = containerCreateOptions(createInput);
    expect(HostConfig.Memory).toBe(4294967296);
    expect(HostConfig.MemorySwap).toBe(4294967296);
  });

  it("honours an explicit RAKAZO_COMPUTER_MEMORY over the drop-in", () => {
    Object.assign(process.env, selfHostDropInEnv());
    process.env.RAKAZO_COMPUTER_MEMORY = "3g";
    const { HostConfig } = containerCreateOptions(createInput);
    expect(HostConfig.Memory).toBe(3 * GIB);
    expect(HostConfig.MemorySwap).toBe(3 * GIB);
  });

  it("keeps upstream's 2 GiB without the drop-in", () => {
    process.env.RAKAZO_COMPUTER_MEMORY = "";
    const { HostConfig } = containerCreateOptions(createInput);
    expect(HostConfig.Memory).toBe(2 * GIB);
    expect(HostConfig.MemorySwap).toBe(2 * GIB);
  });

  it("names the fork variable when its value is malformed", () => {
    process.env[FORK_COMPUTER_MEMORY_DEFAULT_ENV] = "4 gigs";
    expect(() => containerCreateOptions(createInput)).toThrow(/FORK_COMPUTER_MEMORY_DEFAULT/);
  });
});
