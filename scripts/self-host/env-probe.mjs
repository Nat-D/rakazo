#!/usr/bin/env node
// Answers yes/no questions about the settings `pnpm dev` (scripts/dev.mjs) runs with under the
// rakazo.service user unit, without printing any value. It reads `.env` and the unit's environment
// into memory and prints fixed tokens only, such as `database_url=set host=loopback port=match`.
// Ports, host names and database names are compared, never printed. The one value it hands on is
// the database name, written to a 0600 file for the backup (--db-name-file).
//
// Usage: node scripts/self-host/env-probe.mjs --root <checkout> [--expect-port <n>]
//          [--db-name-file <file>] [--check --backend compose|managed --tailnet on|off
//          --dev-host unset|loopback]
// Exit codes: 0 ok, 1 refused by --check, 2 bad arguments or the unit could not be read.
// See scripts/self-host/README.md and docs/plans/self-host-vm-update.md (sections 4.1 and 5).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const UNIT = "rakazo.service";
export const DEFAULT_PORTS = { WEB_PORT: "5173", API_PORT: "3100", SUPERVISOR_PORT: "7091" };

/** KEY=VALUE lines as dotenv and systemd environment files write them. */
export function parseEnvFile(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    values[match[1]] = value;
  }
  return values;
}

/** Words of a `systemctl show` value: whitespace-separated, with "…" or '…' quoting and \ escapes. */
export function splitWords(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\\" && i + 1 < text.length && quote !== "'") {
      word = (word ?? "") + text[++i];
    } else if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

function assignments(words) {
  const values = {};
  for (const word of words) {
    const at = word.indexOf("=");
    if (at > 0) values[word.slice(0, at)] = word.slice(at + 1);
  }
  return values;
}

function systemctl(args) {
  return execFileSync("systemctl", ["--user", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The environment the unit gives `pnpm dev`: the user manager's, then the unit's `Environment=`,
 * then its `EnvironmentFile=` files, which systemd lets override `Environment=`.
 */
export function unitEnvironment(read = systemctl) {
  const manager = parseEnvFile(read(["show-environment"]).replace(/^(\w+)=\$'(.*)'$/gm, "$1=$2"));
  const unit = {};
  const files = [];
  for (const line of read(["show", "-p", "Environment", "-p", "EnvironmentFiles", UNIT]).split(
    "\n",
  )) {
    if (line.startsWith("Environment=")) {
      Object.assign(unit, assignments(splitWords(line.slice("Environment=".length))));
    } else if (line.startsWith("EnvironmentFiles=")) {
      const file = line.slice("EnvironmentFiles=".length).replace(/\s+\(ignore_errors=\w+\)$/, "");
      if (file) files.push(file);
    }
  }
  const fromFiles = {};
  for (const file of files) {
    if (existsSync(file)) Object.assign(fromFiles, parseEnvFile(readFileSync(file, "utf8")));
  }
  return { values: { ...manager, ...unit, ...fromFiles }, names: Object.keys(unit).sort() };
}

export function isLoopbackHost(host) {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost") return true;
  if (isIP(bare) === 4) return bare.split(".")[0] === "127";
  if (isIP(bare) === 6) return bare === "::1" || bare === "0:0:0:0:0:0:0:1";
  return false;
}

const present = (value) => value !== undefined && value !== "";

function hostToken(value) {
  if (!present(value)) return "unset";
  return isLoopbackHost(value.trim()) ? "loopback" : "other";
}

function urlTarget(value) {
  const url = new URL(value);
  return {
    host: url.hostname,
    port: url.port || "5432",
    db: decodeURIComponent(url.pathname.slice(1)),
  };
}

/**
 * Fixed tokens describing the effective settings. `setting` mirrors dev.mjs: the unit's
 * environment first, then `.env`. Returns the database name separately; it is never a token.
 */
export function probe(setting, { expectPort } = {}) {
  const tokens = {};
  let dbName;
  const databaseUrl = setting("DATABASE_URL");
  if (!present(databaseUrl)) {
    tokens.database_url = "unset";
    tokens.backend = "managed";
  } else {
    tokens.database_url = "set";
    try {
      const target = urlTarget(databaseUrl);
      dbName = target.db;
      tokens.host = isLoopbackHost(target.host) ? "loopback" : "other";
      if (expectPort !== undefined) tokens.port = target.port === expectPort ? "match" : "mismatch";
      tokens.db = target.db ? "named" : "missing";
      const migration = setting("DATABASE_MIGRATION_URL");
      if (!present(migration)) tokens.migration_url = "unset";
      else {
        const other = urlTarget(migration);
        tokens.migration_url =
          other.host === target.host && other.port === target.port && other.db === target.db
            ? "same"
            : "different";
      }
      tokens.backend =
        tokens.host === "loopback" && tokens.db === "named" ? "compose" : "unsupported";
    } catch {
      tokens.host = "invalid";
      tokens.backend = "unsupported";
    }
  }
  tokens.run_with = present(setting("RAKAZO_DEV_RUN_WITH")?.trim()) ? "set" : "unset";
  tokens.deployed_migrations = present(setting("RAKAZO_DEPLOYED_MIGRATIONS")) ? "set" : "unset";
  tokens.tailnet = /^(1|true)$/i.test(setting("RAKAZO_DEV_TAILNET") ?? "") ? "on" : "off";
  tokens.dev_host = hostToken(setting("RAKAZO_DEV_HOST"));
  tokens.api_host = hostToken(setting("API_HOST"));
  tokens.supervisor_host = hostToken(setting("SUPERVISOR_HOST"));
  for (const [name, port] of Object.entries(DEFAULT_PORTS)) {
    const value = setting(name);
    tokens[name.toLowerCase()] = !present(value)
      ? "unset"
      : value.trim() === port
        ? "default"
        : "other";
  }
  return { tokens, dbName };
}

/** Why the configured setup does not hold, one line per reason; empty when it does. */
export function refusals(tokens, expected) {
  const out = [];
  const refuse = (token, why) => out.push(`${token}=${tokens[token]}: ${why}`);
  if (tokens.backend !== expected.backend) {
    out.push(
      `backend=${tokens.backend}: the config says ${expected.backend}; redo P2 (README "First run")`,
    );
  }
  if (expected.backend === "compose" && tokens.database_url === "set") {
    if (tokens.host !== "loopback") refuse("host", "DATABASE_URL must name a loopback host");
    if (tokens.port !== "match") {
      refuse("port", "DATABASE_URL's port is not the port Compose publishes for postgres");
    }
    if (tokens.migration_url === "different") {
      refuse("migration_url", "DATABASE_MIGRATION_URL names another host, port or database");
    }
  }
  if (tokens.run_with === "set") {
    refuse("run_with", "RAKAZO_DEV_RUN_WITH hides settings the update cannot check");
  }
  if (tokens.tailnet !== expected.tailnet) {
    refuse("tailnet", `RAKAZO_DEV_TAILNET does not match the config (${expected.tailnet})`);
  }
  if (tokens.dev_host !== expected.devHost) {
    refuse(
      "dev_host",
      tokens.dev_host === "other"
        ? "RAKAZO_DEV_HOST must be a loopback address"
        : `RAKAZO_DEV_HOST does not match the config (${expected.devHost})`,
    );
  }
  if (tokens.api_host === "other") refuse("api_host", "API_HOST must be unset or loopback");
  if (tokens.supervisor_host === "other") {
    refuse("supervisor_host", "SUPERVISOR_HOST must be unset or loopback");
  }
  for (const name of Object.keys(DEFAULT_PORTS)) {
    const token = name.toLowerCase();
    if (tokens[token] === "other") {
      refuse(token, `${name} must be unset or ${DEFAULT_PORTS[name]}; the update checks only that`);
    }
  }
  return out;
}

function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        root: { type: "string" },
        "expect-port": { type: "string" },
        "db-name-file": { type: "string" },
        "unit-names": { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        backend: { type: "string" },
        tailnet: { type: "string" },
        "dev-host": { type: "string" },
      },
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`env-probe: ${error.message}\n`);
    return 2;
  }
  const root = values.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const envFile = path.join(root, ".env");
  const fileEnv = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  let unit;
  try {
    unit = unitEnvironment();
  } catch {
    process.stderr.write("env-probe: could not read rakazo.service's environment\n");
    return 2;
  }
  const setting = (name) => unit.values[name] ?? fileEnv[name];
  const { tokens, dbName } = probe(setting, { expectPort: values["expect-port"] });
  process.stdout.write(
    `${Object.entries(tokens)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ")}\n`,
  );
  if (values["unit-names"])
    process.stdout.write(`unit_environment_names=${unit.names.join(",")}\n`);
  if (values["db-name-file"]) {
    writeFileSync(values["db-name-file"], dbName ?? "", { mode: 0o600 });
  }
  if (!values.check) return 0;
  const expected = {
    backend: values.backend,
    tailnet: values.tailnet,
    devHost: values["dev-host"],
  };
  if (!["compose", "managed"].includes(expected.backend)) {
    process.stderr.write("env-probe: --check needs --backend compose|managed\n");
    return 2;
  }
  const refused = refusals(tokens, expected);
  for (const line of refused) process.stdout.write(`refused: ${line}\n`);
  return refused.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
