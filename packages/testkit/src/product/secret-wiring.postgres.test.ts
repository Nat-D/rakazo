import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { SecretSourceConfig, SecretSources } from "@rakazo/adapters";
import { EncryptedSecretStore, ScriptedAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { asSystem } from "../system-db.js";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

// Obviously fake values, long enough to pass the strength rule.
const HUB_KEY = "SENTINEL-fake-hub-webhook-key-0123456789-abcdef";
const HUB_TOKEN = "SENTINEL-fake-hub-agent-token-9876543210-zyxwv";
const FILES: Record<string, string> = {
  "lead.webhook-secret": `${HUB_KEY}\n`,
  "agent-tokens/lead": `${HUB_TOKEN}\n`,
};

describeIntegration("wiring a Lead's secrets by reference", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-secret-wiring-"));
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let source: SecretSourceConfig | undefined;
  const read = vi.fn(async (_source: SecretSourceConfig, key: string) => {
    const content = FILES[key];
    if (content === undefined) throw new Error("missing");
    return new TextEncoder().encode(content);
  });
  // The source names users and bots that exist only once the test signed up.
  const sources: SecretSources = {
    get: (name) => (source && source.name === name ? source : undefined),
    read,
  };

  beforeAll(async () => {
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      defaultProvider: "scripted",
      defaultModel: "scripted",
      secretSources: sources,
      remoteConnectors: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      },
    });
    db = asSystem(handles.prisma);
  });
  afterAll(async () => {
    await handles?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("wires the Lead after the owner allows each card, and no value reaches anything the bot or a log sees", async () => {
    const seen: string[] = [];
    const calls = [
      {
        name: "set_child_webhook_secret",
        args: { bot_id: "", secret_ref: { source: "hub", key: "lead.webhook-secret" } },
      },
      {
        name: "wire_child_mcp_server",
        args: {
          bot_id: "",
          name: "Session hub",
          endpoint: "https://hub.example.test:8443/mcp",
          transport: "streamable_http",
          header_refs: {
            Authorization: { source: "hub", key: "agent-tokens/lead", prefix: "Bearer " },
          },
        },
      },
    ];
    const runtime = vi
      .spyOn(ScriptedAgentRuntime.prototype, "run")
      .mockImplementation(async function* (request): AsyncIterable<AgentRuntimeEvent> {
        seen.push(JSON.stringify({ prompt: request.prompt, history: request.history }));
        for (const [index, call] of calls.entries()) {
          yield { type: "tool", ...call, executionId: `${request.runId}:${index}` };
        }
        yield { type: "done", text: "Done" };
      });
    try {
      const { cookie, me, chief, lead, thread, run } = await seed("allow");
      for (const call of calls) call.args.bot_id = lead.id;
      const oldKey = await rpc<{ secret: string }>(cookie, "bots/rotateWebhookSecret", {
        botId: lead.id,
      });
      source = sourceFor(me, chief.id, lead.id);
      await continueRun(run.id);
      await allowCard(cookie, chief.id, run.id, "Set the webhook key of");
      await allowCard(cookie, chief.id, run.id, "Connect MCP server");
      await vi.waitFor(
        async () =>
          expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            status: "completed",
          }),
        { timeout: 15_000 },
      );

      // The Lead's key is the hub's value now, and only the Lead got the server.
      const store = new EncryptedSecretStore(resolveEncryptionKey());
      const leadRow = await db.bot.findUniqueOrThrow({ where: { id: lead.id } });
      const key = await db.secret.findUniqueOrThrow({ where: { id: leadRow.webhookSecretId! } });
      expect(await store.load(key.ciphertext, key.id)).toBe(HUB_KEY);
      const assignments = await db.botMcpServer.findMany({ where: { userId: me.userId } });
      expect(assignments.map((row) => row.botId)).toEqual([lead.id]);
      expect(
        await db.message.count({
          where: { threadId: thread.id, blocks: { array_contains: [{ kind: "mcp_approval" }] } },
        }),
      ).toBe(0);

      // A delivery signed with the hub's value is accepted; one with the old key is not.
      expect(await deliver(lead.id, HUB_KEY)).not.toBe(401);
      expect(await deliver(lead.id, oldKey.secret)).toBe(401);

      await expectNoValueAnywhere(me, thread.id, seen);
    } finally {
      runtime.mockRestore();
      source = undefined;
    }
  });

  it("writes nothing when the owner denies, or when the bot asks again after a denial", async () => {
    const seen: string[] = [];
    const call = {
      name: "set_child_webhook_secret",
      args: { bot_id: "", secret_ref: { source: "hub", key: "lead.webhook-secret" } },
    };
    const runtime = vi
      .spyOn(ScriptedAgentRuntime.prototype, "run")
      .mockImplementation(async function* (request): AsyncIterable<AgentRuntimeEvent> {
        seen.push(JSON.stringify({ prompt: request.prompt, history: request.history }));
        // The same request twice: the second repeats a denied one.
        yield { type: "tool", ...call, executionId: `${request.runId}:0` };
        yield { type: "tool", ...call, executionId: `${request.runId}:1` };
        yield { type: "done", text: "Done" };
      });
    try {
      const { cookie, me, chief, lead, thread, run } = await seed("deny");
      call.args.bot_id = lead.id;
      source = sourceFor(me, chief.id, lead.id);
      await continueRun(run.id);
      const card = await pendingCard(run.id, "Set the webhook key of");
      await rpc(cookie, "threads/answer", {
        botId: chief.id,
        runId: run.id,
        messageId: card.id,
        answer: "deny",
      });
      await vi.waitFor(
        async () =>
          expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            status: "completed",
          }),
        { timeout: 15_000 },
      );
      expect((await db.bot.findUniqueOrThrow({ where: { id: lead.id } })).webhookSecretId).toBe(
        null,
      );
      await expectNoValueAnywhere(me, thread.id, seen);
    } finally {
      runtime.mockRestore();
      source = undefined;
    }
  });

  function sourceFor(
    me: { userId: string; spaceId: string },
    chiefId: string,
    leadId: string,
  ): SecretSourceConfig {
    return {
      name: "hub",
      userId: me.userId,
      spaceId: me.spaceId,
      transport: {
        kind: "ssh_file",
        host: "hub.example.test",
        port: 22,
        user: "reader",
        hostKeySha256: `SHA256:${"A".repeat(43)}`,
        privateKeyFile: "/fake/reader",
      },
      allowedUses: ["webhook_secret", "mcp_credential"],
      allowedOrigins: ["https://hub.example.test:8443"],
      allowedBots: [chiefId],
      allowedTargets: [leadId],
    };
  }

  async function deliver(botId: string, key: string): Promise<number> {
    const body = JSON.stringify({ event: "ping" });
    const id = `msg_${stamp}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(key, "utf8"))
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64");
    const response = await handles.app.request(`/api/v1/bots/${botId}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
      body,
    });
    return response.status;
  }

  /** Model context, chat, events, effects, audit rows and errors, in every encoding. */
  async function expectNoValueAnywhere(
    me: { userId: string; spaceId: string },
    threadId: string,
    seen: string[],
  ) {
    const everything = JSON.stringify([
      seen,
      await db.message.findMany({ where: { threadId }, select: { blocks: true } }),
      await db.event.findMany({ where: { threadId }, select: { payload: true } }),
      await db.externalEffect.findMany({
        where: { spaceId: me.spaceId },
        select: { request: true, result: true },
      }),
      await db.run.findMany({ where: { threadId }, select: { error: true } }),
      await db.securityEvent.findMany({ where: { userId: me.userId } }),
      await db.auditEvent.findMany({ where: { spaceId: me.spaceId } }),
    ]);
    for (const value of [HUB_KEY, HUB_TOKEN]) {
      for (const form of [
        value,
        Buffer.from(value).toString("base64"),
        Buffer.from(value).toString("base64url"),
        encodeURIComponent(value),
      ]) {
        expect(everything).not.toContain(form);
      }
    }
  }

  async function pendingCard(runId: string, title: string) {
    return vi.waitFor(
      async () => {
        const message = await db.message.findFirstOrThrow({
          where: { runId, role: "bot" },
          orderBy: { createdAt: "desc" },
        });
        expect(message.blocks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "ask",
              status: "pending",
              text: expect.stringContaining(title),
            }),
          ]),
        );
        return message;
      },
      { timeout: 15_000 },
    );
  }

  async function allowCard(cookie: string, botId: string, runId: string, title: string) {
    const card = await pendingCard(runId, title);
    // Allow and Deny only: the owner can never allow these for good.
    const block = (card.blocks as Array<{ actions?: Array<{ id: string }> }>).find(
      (entry) => entry.actions,
    );
    expect(block?.actions?.map((action) => action.id)).toEqual(["allow", "deny"]);
    // Nothing is written before the owner answers.
    await rpc(cookie, "threads/answer", { botId, runId, messageId: card.id, answer: "allow" });
  }

  async function continueRun(runId: string) {
    await runAsSystem("background job run.continue", () =>
      handles.executor.continueRun(runId, "test-worker"),
    );
  }

  async function seed(label: string) {
    const cookie = await signup(`wiring-${label}-${stamp}@rakazo.test`, `Owner ${label}`);
    const me = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    const bot = (name: string) =>
      rpc<{ id: string }>(cookie, "bots/create", {
        name,
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
    const chief = await bot(`Chief ${label}`);
    // Created by hand, so only the source's target list lets Chief reach it.
    const lead = await bot(`Lead ${label}`);
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: chief.id } });
    const task = await db.task.create({
      data: {
        spaceId: me.spaceId,
        botId: chief.id,
        threadId: thread.id,
        userId: me.userId,
        prompt: "Connect the Lead to the hub",
        status: "queued",
      },
    });
    const run = await db.run.create({
      data: {
        spaceId: me.spaceId,
        botId: chief.id,
        threadId: thread.id,
        taskId: task.id,
        userId: me.userId,
        status: "queued",
        trigger: "user",
      },
    });
    return { cookie, me, chief, lead, thread, run };
  }

  async function signup(email: string, name: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ email, password: "password12", name }),
    });
    expect(response.status).toBeLessThan(400);
    const raw = response.headers.get("set-cookie") ?? "";
    const match = raw.match(/better-auth\.session_token=([^;]+)/);
    expect(match?.[1]).toBeTruthy();
    return `better-auth.session_token=${match![1]}`;
  }

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:5173",
        cookie,
      },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T; error?: { message?: string } };
    if (!response.ok || payload.error) {
      throw new Error(payload.error?.message ?? `${procedure} failed (${response.status})`);
    }
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }
});
