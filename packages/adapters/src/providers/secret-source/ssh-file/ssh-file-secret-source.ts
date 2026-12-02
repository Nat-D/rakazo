import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { deadlineSignal } from "@rakazo/core";
import { SECRET_REF_MAX_BYTES } from "@rakazo/core/node/secret-ref-value";
import type { Client, SFTPWrapper } from "ssh2";
import type { SshFileSourceTransport } from "../../../secrets/sources/secret-sources.js";
import { SecretSourceReadError } from "../../../secrets/sources/secret-sources.js";

/** Connect and read must both finish within this long. */
export const SSH_FILE_READ_TIMEOUT_MS = 10_000;
const NO_SUCH_FILE = 2;

/** The host key's fingerprint as `ssh-keygen -lf` prints it. */
export function sshHostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/**
 * Read one file over SFTP: one connection, the SFTP subsystem only (never a shell or exec), a
 * pinned host key with no trust on first use, a regular file of at most 16 KiB, and 10 seconds for
 * all of it. The path is taken from the root of the account's chroot. Failures are codes only;
 * nothing the remote side says is kept.
 */
export async function readSshFile(
  transport: SshFileSourceTransport,
  key: string,
  signal: AbortSignal,
  timeoutMs = SSH_FILE_READ_TIMEOUT_MS,
): Promise<Uint8Array> {
  let privateKey: Buffer;
  try {
    privateKey = await readFile(transport.privateKeyFile);
  } catch {
    throw new SecretSourceReadError("failed");
  }
  const { Client } = await import("ssh2");
  const client = new Client();
  let hostKeyRejected = false;
  const deadline = deadlineSignal(timeoutMs, signal);
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    const finish = (error: SecretSourceReadError | undefined, value?: Uint8Array) => {
      if (settled) return;
      settled = true;
      deadline.removeEventListener("abort", onAbort);
      client.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const onAbort = () => finish(new SecretSourceReadError("timeout"));
    if (deadline.aborted) return onAbort();
    deadline.addEventListener("abort", onAbort, { once: true });
    client.on("error", () =>
      finish(new SecretSourceReadError(hostKeyRejected ? "host_key_mismatch" : "failed")),
    );
    client.on("close", () =>
      finish(new SecretSourceReadError(hostKeyRejected ? "host_key_mismatch" : "failed")),
    );
    client.on("ready", () => {
      client.sftp((error, sftp) => {
        if (error) return finish(new SecretSourceReadError("failed"));
        readWhole(sftp, `/${key}`).then(
          (value) => finish(undefined, value),
          (failure: unknown) =>
            finish(
              failure instanceof SecretSourceReadError
                ? failure
                : new SecretSourceReadError("failed"),
            ),
        );
      });
    });
    connect(client, transport, privateKey, timeoutMs, (presented) => {
      const matches = sshHostKeyFingerprint(presented) === transport.hostKeySha256;
      if (!matches) hostKeyRejected = true;
      return matches;
    });
  });
}

function connect(
  client: Client,
  transport: SshFileSourceTransport,
  privateKey: Buffer,
  timeoutMs: number,
  hostVerifier: (key: Buffer) => boolean,
) {
  client.connect({
    host: transport.host,
    port: transport.port,
    username: transport.user,
    privateKey,
    hostVerifier,
    readyTimeout: timeoutMs,
    tryKeyboard: false,
    keepaliveInterval: 0,
  });
}

function readWhole(sftp: SFTPWrapper, path: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    sftp.open(path, "r", (openError, handle) => {
      if (openError) {
        const code = (openError as { code?: unknown }).code;
        return reject(new SecretSourceReadError(code === NO_SUCH_FILE ? "not_found" : "failed"));
      }
      const close = (then: () => void) => sftp.close(handle, () => then());
      sftp.fstat(handle, (statError, stats) => {
        if (statError) return close(() => reject(new SecretSourceReadError("failed")));
        if (!stats.isFile()) return close(() => reject(new SecretSourceReadError("not_regular")));
        if (stats.size > SECRET_REF_MAX_BYTES)
          return close(() => reject(new SecretSourceReadError("too_large")));
        // One byte past the cap tells a file that grew after fstat from one that did not.
        const buffer = Buffer.alloc(SECRET_REF_MAX_BYTES + 1);
        let filled = 0;
        const next = () => {
          sftp.read(handle, buffer, filled, buffer.length - filled, filled, (readError, bytes) => {
            if (readError) return close(() => reject(new SecretSourceReadError("failed")));
            filled += bytes;
            if (filled > SECRET_REF_MAX_BYTES)
              return close(() => reject(new SecretSourceReadError("too_large")));
            if (bytes === 0) return close(() => resolve(buffer.subarray(0, filled)));
            next();
          });
        };
        next();
      });
    });
  });
}
