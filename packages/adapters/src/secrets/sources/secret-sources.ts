import { readFileSync, statSync } from "node:fs";
import type { SecretRefUse } from "@rakazo/contracts";
import { SecretRefUseSchema, SecretSourceName } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";

/** Why a read through a source failed, as a code. Remote output is never kept. */
export const SECRET_SOURCE_READ_FAILURES = [
  "host_key_mismatch",
  "not_found",
  "not_regular",
  "too_large",
  "timeout",
  "failed",
] as const;
export type SecretSourceReadFailure = (typeof SECRET_SOURCE_READ_FAILURES)[number];

export class SecretSourceReadError extends Error {
  constructor(readonly reason: SecretSourceReadFailure) {
    super("Could not read reference");
    this.name = "SecretSourceReadError";
  }
}

const SshFileSourceSchema = z.strictObject({
  kind: z.literal("ssh_file"),
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535).default(22),
  user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/),
  /** The host key's SHA-256 fingerprint as `ssh-keygen -lf` prints it. */
  hostKeySha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  /** An absolute path to the private key, readable only by the API and worker user. */
  privateKeyFile: z.string().startsWith("/"),
});
export type SshFileSourceTransport = z.infer<typeof SshFileSourceSchema>;

const LocalFileSourceSchema = z.strictObject({
  kind: z.literal("local_file"),
  /** An absolute path to a directory the API and worker user can read; keys are joined to it. */
  directory: z.string().startsWith("/"),
});
export type LocalFileSourceTransport = z.infer<typeof LocalFileSourceSchema>;

const TransportSchema = z.discriminatedUnion("kind", [SshFileSourceSchema, LocalFileSourceSchema]);

const Origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;
  } catch {
    return false;
  }
}, "Not an origin like https://host:port");

const SecretSourceConfigSchema = z.strictObject({
  name: SecretSourceName,
  /** The one user who owns the source, and the one Space it is used in. */
  userId: z.string().min(1).max(128),
  spaceId: z.string().min(1).max(128),
  transport: TransportSchema,
  allowedUses: z.array(SecretRefUseSchema).min(1),
  /** For an MCP credential: the endpoint origins a value may be sent to. */
  allowedOrigins: z.array(Origin).default([]),
  /** Managing bots that may use the source. None by default. */
  allowedBots: z.array(z.string().min(1).max(128)).default([]),
  /** Bots a value may be wired into besides the caller's direct children. */
  allowedTargets: z.array(z.string().min(1).max(128)).default([]),
});
export type SecretSourceConfig = z.infer<typeof SecretSourceConfigSchema>;

export const SecretSourcesFileSchema = z
  .strictObject({ sources: z.array(SecretSourceConfigSchema).max(100) })
  .refine(
    (file) => new Set(file.sources.map((source) => source.name)).size === file.sources.length,
    "Source names must be unique",
  );

/** Reads one key's bytes through a source, or throws SecretSourceReadError. */
export type SecretSourceReader = (
  source: SecretSourceConfig,
  key: string,
  signal: AbortSignal,
) => Promise<Uint8Array>;

/** The deployment's secret sources: what each allows, and how to read through one. */
export type SecretSources = {
  get(name: string): SecretSourceConfig | undefined;
  read: SecretSourceReader;
};

export function createSecretSources(
  configs: readonly SecretSourceConfig[],
  read: SecretSourceReader = readThroughTransport,
): SecretSources {
  const byName = new Map(configs.map((config) => [config.name, config]));
  return { get: (name) => byName.get(name), read };
}

async function readThroughTransport(
  source: SecretSourceConfig,
  key: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (source.transport.kind === "local_file") {
    const { readLocalFile } = await import(
      "../../providers/secret-source/local-file/local-file-secret-source.js"
    );
    return readLocalFile(source.transport, key, signal);
  }
  // Only a deployment that declares an SSH source loads the SSH client.
  const { readSshFile } = await import(
    "../../providers/secret-source/ssh-file/ssh-file-secret-source.js"
  );
  return readSshFile(source.transport, key, signal);
}

/**
 * The sources named by `SECRET_SOURCES_FILE`, read once at start. Unset turns the feature off; a
 * file that cannot be read or does not match the schema turns it off too, and says why in the log.
 */
export function loadSecretSources(path: string | undefined): SecretSources | undefined {
  const file = path?.trim();
  if (!file) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    getLogger().error("secret_sources.unreadable", {
      "error.type": error instanceof Error ? error.name : "unknown",
    });
    return undefined;
  }
  const checked = SecretSourcesFileSchema.safeParse(parsed);
  if (!checked.success) {
    getLogger().error("secret_sources.invalid", {
      "error.message": checked.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")
        .slice(0, 1000),
    });
    return undefined;
  }
  for (const source of checked.data.sources) warnIfDirectoryWritable(source);
  return createSecretSources(checked.data.sources);
}

/** A local directory that others can write to lets them plant or swap secrets: warn, don't fail. */
function warnIfDirectoryWritable(source: SecretSourceConfig) {
  if (source.transport.kind !== "local_file") return;
  try {
    if (statSync(source.transport.directory).mode & 0o022) {
      getLogger().warn("secret_sources.directory_writable", { "secret_source.name": source.name });
    }
  } catch {
    // A missing directory shows up as a failed read, with its own code.
  }
}

export function sourceAllowsUse(source: SecretSourceConfig, use: SecretRefUse): boolean {
  return source.allowedUses.includes(use);
}
