import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { sep } from "node:path";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { SECRET_REF_MAX_BYTES } from "@rakazo/core/node/secret-ref-value";
import { bestEffort } from "@rakazo/logging";
import type { LocalFileSourceTransport } from "../../../secrets/sources/secret-sources.js";
import { SecretSourceReadError } from "../../../secrets/sources/secret-sources.js";

/** The read must finish within this long. */
export const LOCAL_FILE_READ_TIMEOUT_MS = 10_000;

const MISSING = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Read one file from a local directory. The key must already be a valid secret key. The path is
 * resolved with `realpath` and refused (as `not_found`) unless it stays inside the directory,
 * symlinks included. The file is opened with `O_NOFOLLOW` (and `O_NONBLOCK`, so a FIFO cannot hang
 * the open), checked with `fstat` on that descriptor (a regular file of at most 16 KiB), and read
 * from that descriptor only. Failures are codes only; no path or content is kept.
 */
export async function readLocalFile(
  transport: LocalFileSourceTransport,
  key: string,
  signal: AbortSignal,
  timeoutMs = LOCAL_FILE_READ_TIMEOUT_MS,
): Promise<Uint8Array> {
  const deadline = deadlineSignal(timeoutMs, signal);
  try {
    return await withAbort(readWithin(transport.directory, key, deadline), deadline);
  } catch (error) {
    if (error instanceof SecretSourceReadError && error.reason !== "timeout") throw error;
    throw new SecretSourceReadError(deadline.aborted ? "timeout" : "failed");
  }
}

async function readWithin(
  directory: string,
  key: string,
  deadline: AbortSignal,
): Promise<Uint8Array> {
  let root: string;
  try {
    root = await realpath(directory);
  } catch {
    throw new SecretSourceReadError("failed");
  }
  let target: string;
  try {
    target = await realpath(`${root}${sep}${key}`);
  } catch (error) {
    throw new SecretSourceReadError(MISSING.has(errorCode(error) ?? "") ? "not_found" : "failed");
  }
  if (!target.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new SecretSourceReadError("not_found");
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new SecretSourceReadError(MISSING.has(errorCode(error) ?? "") ? "not_found" : "failed");
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new SecretSourceReadError("not_regular");
    if (stats.size > SECRET_REF_MAX_BYTES) throw new SecretSourceReadError("too_large");
    // One byte past the cap tells a file that grew after fstat from one that did not.
    const buffer = Buffer.alloc(SECRET_REF_MAX_BYTES + 1);
    let filled = 0;
    for (;;) {
      if (deadline.aborted) throw new SecretSourceReadError("timeout");
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      filled += bytesRead;
      if (filled > SECRET_REF_MAX_BYTES) throw new SecretSourceReadError("too_large");
      if (bytesRead === 0) return buffer.subarray(0, filled);
    }
  } catch (error) {
    throw error instanceof SecretSourceReadError ? error : new SecretSourceReadError("failed");
  } finally {
    await bestEffort("close secret file", handle.close());
  }
}
