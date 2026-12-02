import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo, Server as NetServer, Socket } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Connection } from "ssh2";
import { Server, utils } from "ssh2";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readSshFile, sshHostKeyFingerprint } from "./ssh-file-secret-source.js";

const { STATUS_CODE } = utils.sftp;
const VALUE = "fake-hub-value-0123456789-abcdefghijklmnop\n";

const files: Record<string, { data: Buffer; directory?: boolean; size?: number }> = {
  "/lead.webhook-secret": { data: Buffer.from(VALUE) },
  "/agent-tokens": { data: Buffer.alloc(0), directory: true },
  "/huge": { data: Buffer.alloc(0), size: 64 * 1024 },
};

describe("readSshFile", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-file-source-"));
  const hostKey = utils.generateKeyPairSync("ed25519");
  const otherHostKey = utils.generateKeyPairSync("ed25519");
  const clientKey = utils.generateKeyPairSync("ed25519");
  const keyFile = path.join(dir, "reader");
  writeFileSync(keyFile, clientKey.private, { mode: 0o600 });
  const allowedKey = utils.parseKey(clientKey.public);
  if (allowedKey instanceof Error) throw allowedKey;
  const parsedHost = utils.parseKey(hostKey.public);
  if (parsedHost instanceof Error) throw parsedHost;
  const pin = sshHostKeyFingerprint(parsedHost.getPublicSSH());
  const seen = { connections: 0, authenticated: 0, sessionRequests: [] as string[] };
  let server: Server;
  let silent: NetServer;
  let port = 0;
  let silentPort = 0;
  const silentSockets: Socket[] = [];

  beforeAll(async () => {
    server = new Server({ hostKeys: [hostKey.private] }, (client: Connection) => {
      seen.connections += 1;
      client.on("error", () => undefined);
      client.on("authentication", (auth) => {
        if (
          auth.method === "publickey" &&
          auth.key.data.equals(allowedKey.getPublicSSH()) &&
          (!auth.signature || allowedKey.verify(auth.blob!, auth.signature, auth.hashAlgo) === true)
        ) {
          seen.authenticated += 1;
          return auth.accept();
        }
        auth.reject(["publickey"]);
      });
      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          for (const kind of ["exec", "shell", "pty", "env"] as const) {
            session.on(kind as "exec", (_accept, reject) => {
              seen.sessionRequests.push(kind);
              reject?.();
            });
          }
          session.on("sftp", (acceptSftp) => {
            seen.sessionRequests.push("sftp");
            const sftp = acceptSftp();
            const open = new Map<number, string>();
            let next = 0;
            sftp.on("OPEN", (reqid, filename) => {
              if (!files[filename]) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
              const handle = Buffer.alloc(4);
              handle.writeUInt32BE(next);
              open.set(next++, filename);
              sftp.handle(reqid, handle);
            });
            sftp.on("FSTAT", (reqid, handle) => {
              const file = files[open.get(handle.readUInt32BE(0))!]!;
              sftp.attrs(reqid, {
                mode: file.directory ? 0o040755 : 0o100600,
                uid: 0,
                gid: 0,
                size: file.size ?? file.data.length,
                atime: 0,
                mtime: 0,
              });
            });
            sftp.on("READ", (reqid, handle, offset, length) => {
              const file = files[open.get(handle.readUInt32BE(0))!]!;
              if (offset >= file.data.length) return sftp.status(reqid, STATUS_CODE.EOF);
              sftp.data(reqid, file.data.subarray(offset, offset + length));
            });
            sftp.on("CLOSE", (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          });
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    // Accepts the connection and never answers.
    silent = createServer((socket) => {
      silentSockets.push(socket);
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    silentPort = (silent.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const socket of silentSockets) socket.destroy();
    await new Promise((resolve) => silent.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    seen.connections = 0;
    seen.authenticated = 0;
    seen.sessionRequests = [];
  });

  const transport = (overrides: Partial<Parameters<typeof readSshFile>[0]> = {}) => ({
    kind: "ssh_file" as const,
    host: "127.0.0.1",
    port,
    user: "reader",
    hostKeySha256: pin,
    privateKeyFile: keyFile,
    ...overrides,
  });
  const read = (key: string, overrides?: Partial<Parameters<typeof readSshFile>[0]>, ms?: number) =>
    readSshFile(transport(overrides), key, new AbortController().signal, ms);
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => "read",
      (error: { reason?: string; message: string }) => ({
        reason: error.reason,
        message: error.message,
      }),
    );

  it("reads a regular file over SFTP only, from the root of the account's chroot", async () => {
    const bytes = await read("lead.webhook-secret");
    expect(Buffer.from(bytes).toString()).toBe(VALUE);
    expect(seen.sessionRequests).toEqual(["sftp"]);
    expect(seen.connections).toBe(1);
  });

  it("refuses a host key that is not the pinned one, before signing in", async () => {
    const other = utils.parseKey(otherHostKey.public);
    if (other instanceof Error) throw other;
    expect(
      await failure(
        read("lead.webhook-secret", {
          hostKeySha256: sshHostKeyFingerprint(other.getPublicSSH()),
        }),
      ),
    ).toEqual({ reason: "host_key_mismatch", message: "Could not read reference" });
    expect(seen.authenticated).toBe(0);
  });

  it("says a missing file is missing, and nothing the server said", async () => {
    expect(await failure(read("absent"))).toEqual({
      reason: "not_found",
      message: "Could not read reference",
    });
  });

  it("refuses a directory and a file over 16 KiB without reading them", async () => {
    expect(await failure(read("agent-tokens"))).toMatchObject({ reason: "not_regular" });
    expect(await failure(read("huge"))).toMatchObject({ reason: "too_large" });
  });

  it("gives up on a host that never answers", async () => {
    expect(await failure(read("lead.webhook-secret", { port: silentPort }, 300))).toMatchObject({
      reason: "timeout",
    });
  });

  it("fails without connecting when the private key file is missing", async () => {
    expect(
      await failure(read("lead.webhook-secret", { privateKeyFile: path.join(dir, "absent") })),
    ).toMatchObject({ reason: "failed" });
    expect(seen.connections).toBe(0);
  });
});
