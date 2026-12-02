import { installSecurityEventStore } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecretSourceConfig } from "./secret-sources.js";
import { createSecretSources, SecretSourceReadError } from "./secret-sources.js";
import type { SecretWiringDeps, SecretWiringRun } from "./secret-wiring.js";
import { checkSecretWiring, isRefused } from "./secret-wiring.js";
import { applySecretWiring, prepareSecretWiring } from "./secret-wiring-tools.js";

const SENTINEL = "SENTINEL-fake-hub-value-0123456789-abcdefghijk";
const OTHER_VALUE = "OTHERVAL-fake-hub-value-9876543210-zyxwvutsrqp";
const FILES: Record<string, string> = {
  "lead.webhook-secret": `${SENTINEL}\n`,
  "agent-tokens/lead": `${SENTINEL}\n`,
  "short.webhook-secret": "fake-22-byte-value-abc\n",
};

type Bot = {
  id: string;
  name: string;
  userId: string;
  spaceId: string;
  parentBotId: string | null;
  archivedAt: Date | null;
  fleetManagement: boolean;
  webhookSecretId: string | null;
};
type Row = Record<string, unknown>;

const SOURCE: SecretSourceConfig = {
  name: "hub",
  userId: "user-1",
  spaceId: "space-1",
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
  allowedBots: ["chief"],
  allowedTargets: ["lead"],
};

function bot(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    userId: "user-1",
    spaceId: "space-1",
    parentBotId: null,
    archivedAt: null,
    fleetManagement: true,
    webhookSecretId: null,
    ...overrides,
  };
}

function world(
  options: { source?: Partial<SecretSourceConfig>; noSources?: boolean; files?: typeof FILES } = {},
) {
  const bots = new Map<string, Bot>(
    [
      bot("chief"),
      bot("lead"),
      bot("child", { parentBotId: "chief" }),
      bot("grandchild", { parentBotId: "child" }),
      bot("stranger", { parentBotId: "other" }),
      bot("someone", { userId: "user-2", parentBotId: "chief" }),
      bot("retired", { parentBotId: "chief", archivedAt: new Date() }),
    ].map((row) => [row.id, row]),
  );
  const state = {
    secrets: [] as Row[],
    servers: [] as Row[],
    assignments: [] as Row[],
    securityEvents: [] as Row[],
    routines: [] as Row[],
  };
  const vault = new Map<string, string>();
  const failures = { audit: false, assignment: false, pending: false };
  const files = options.files ?? FILES;
  const reader = vi.fn(async (_source: SecretSourceConfig, key: string) => {
    const content = files[key];
    if (content === undefined) throw new SecretSourceReadError("not_found");
    return new TextEncoder().encode(content);
  });
  const match = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) =>
      value && typeof value === "object" && !Array.isArray(value) ? true : row[key] === value,
    );
  const securityCount = ({ where }: { where: Row }) => {
    const and = (where.AND as Array<{ metadata: { path: string[]; equals: string } }>) ?? [];
    const since = (where.createdAt as { gt: Date }).gt;
    return state.securityEvents.filter(
      (row) =>
        row.type === where.type &&
        row.userId === where.userId &&
        (row.createdAt as Date) > since &&
        and.every(({ metadata }) => (row.metadata as Row)[metadata.path[0]!] === metadata.equals),
    ).length;
  };
  const prisma = {
    bot: {
      findUnique: async ({ where }: { where: { id: string } }) => bots.get(where.id) ?? null,
      findFirst: async ({ where }: { where: { id: string; spaceId: string } }) => {
        const row = bots.get(where.id);
        return row && row.spaceId === where.spaceId && !row.archivedAt ? row : null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Bot> }) =>
        Object.assign(bots.get(where.id)!, data),
    },
    routine: {
      count: async ({ where }: { where: Row }) =>
        state.routines.filter((row) => match(row, where)).length,
    },
    externalEffect: { findFirst: async () => (failures.pending ? { id: "effect-1" } : null) },
    secret: {
      findFirst: async ({ where }: { where: Row }) =>
        state.secrets.find((row) => match(row, where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        state.secrets.push(data);
        return data;
      },
      deleteMany: async ({ where }: { where: Row }) => {
        state.secrets = state.secrets.filter((row) => !match(row, where));
        return { count: 1 };
      },
    },
    mcpServer: {
      findFirst: async ({ where }: { where: { AND: [Row, { slug: string }] } }) =>
        state.servers.find(
          (row) => row.slug === where.AND[1].slug && row.userId === where.AND[0].userId,
        ) ?? null,
      findMany: async () => [],
      create: async ({ data }: { data: Row }) => {
        const row = { id: `server-${state.servers.length + 1}`, ...data };
        state.servers.push(row);
        return row;
      },
    },
    botMcpServer: {
      count: async ({ where }: { where: Row }) =>
        state.assignments.filter((row) => match(row, where)).length,
      create: async ({ data }: { data: Row }) => {
        if (failures.assignment) throw new Error("forced failure");
        state.assignments.push(data);
        return data;
      },
    },
    securityEvent: {
      count: async (args: { where: Row }) => securityCount(args),
      create: async ({ data }: { data: Row }) => {
        if (failures.audit) throw new Error("security_events is down");
        state.securityEvents.push({ createdAt: new Date(), ...data });
        return data;
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join("").includes("webhookSecretId")
        ? [{ webhookSecretId: bots.get(String(values[0]))?.webhookSecretId ?? null }]
        : [{ lock: "" }],
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const saved = {
        secrets: [...state.secrets],
        servers: [...state.servers],
        assignments: [...state.assignments],
        securityEvents: [...state.securityEvents],
      };
      const botsSaved = [...bots.values()].map((row) => ({ ...row }));
      try {
        return await fn(prisma);
      } catch (error) {
        Object.assign(state, saved);
        for (const row of botsSaved) bots.set(row.id, row);
        throw error;
      }
    },
  };
  let stored = 0;
  const secretStore = {
    put: vi.fn(async (plaintext: string) => {
      stored += 1;
      const ciphertext = `sealed-${stored}`;
      vault.set(ciphertext, plaintext);
      return { id: `secret-${stored}`, ciphertext };
    }),
    load: vi.fn(async (ciphertext: string) => vault.get(ciphertext) ?? ""),
  };
  const redacted: string[] = [];
  const deps: SecretWiringDeps = {
    prisma: prisma as never,
    secretStore: secretStore as never,
    secretSources: options.noSources
      ? undefined
      : createSecretSources([{ ...SOURCE, ...options.source }], reader),
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    mcpAllowPrivateEndpoint: false,
    redact: (values) => redacted.push(...values),
    signal: new AbortController().signal,
  };
  /** Seed a stored webhook key for a bot, as rotateWebhookSecret would have. */
  const seedWebhookKey = (botId: string, value: string) => {
    const id = `secret-seed-${botId}`;
    vault.set(`sealed-seed-${botId}`, value);
    state.secrets.push({
      id,
      userId: "user-1",
      spaceId: "space-1",
      kind: "webhook",
      ciphertext: `sealed-seed-${botId}`,
    });
    bots.get(botId)!.webhookSecretId = id;
  };
  const started = () =>
    state.securityEvents.filter(
      (row) => row.type === "secret_source.read" && (row.metadata as Row).outcome === "started",
    );
  return { deps, state, bots, vault, reader, failures, redacted, seedWebhookKey, started };
}

const RUN: SecretWiringRun = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "chief",
  groupId: null,
  threadId: "thread-1",
  runId: "run-1",
  watched: true,
  helper: false,
};
const CONTEXT = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};
const webhookArgs = (botId = "lead", key = "lead.webhook-secret") => ({
  bot_id: botId,
  secret_ref: { source: "hub", key },
});
const mcpArgs = (overrides: Record<string, unknown> = {}) => ({
  bot_id: "lead",
  name: "Session hub",
  endpoint: "https://hub.example.test:8443/mcp",
  transport: "streamable_http",
  header_refs: { Authorization: { source: "hub", key: "agent-tokens/lead", prefix: "Bearer " } },
  ...overrides,
});

const sink = createTestSink();
beforeEach(() => {
  sink.events.length = 0;
  installLogger(createLogger({ service: "test", sinks: [sink] }));
});
afterEach(() => installSecurityEventStore(undefined));

/** Rows the security log stores outside a transaction land in the same table. */
function withStore(w: ReturnType<typeof world>) {
  installSecurityEventStore({
    securityEvent: {
      create: async ({ data }: { data: Row }) => {
        w.state.securityEvents.push({ createdAt: new Date(), ...data });
        return data;
      },
    },
  } as never);
  return w;
}

/** Every encoding of the value a leak could take. */
function expectNoValue(...things: unknown[]) {
  const text = JSON.stringify(things);
  for (const value of [SENTINEL, OTHER_VALUE]) {
    for (const form of [
      value,
      Buffer.from(value).toString("base64"),
      Buffer.from(value).toString("base64url"),
      encodeURIComponent(value),
      // Any 16 characters of it in a row.
      ...Array.from({ length: value.length - 15 }, (_, start) => value.slice(start, start + 16)),
    ]) {
      expect(text).not.toContain(form);
    }
  }
}

describe("checkSecretWiring", () => {
  const check = (w: ReturnType<typeof world>, targetBotId: string, run = RUN, origin?: string) =>
    checkSecretWiring(w.deps, run, {
      targetBotId,
      ref: { source: "hub", key: "lead.webhook-secret" },
      use: origin ? "mcp_credential" : "webhook_secret",
      origin,
    }).then((result) => (result.ok ? "ok" : result.reason));

  it("refuses a helper before anything else, even with the feature off", async () => {
    expect(await check(world({ noSources: true }), "lead", { ...RUN, helper: true })).toBe(
      "helper_call",
    );
  });

  it("is off without a source list", async () => {
    expect(await check(world({ noSources: true }), "lead")).toBe("feature_off");
  });

  it("needs the caller's management switch and a watched run", async () => {
    const w = world();
    w.bots.get("chief")!.fleetManagement = false;
    expect(await check(w, "lead")).toBe("management_off");
    expect(await check(world(), "lead", { ...RUN, watched: false })).toBe("run_not_watched");
  });

  it("allows a direct child and a listed target only", async () => {
    const w = world();
    expect(await check(w, "child")).toBe("ok");
    expect(await check(w, "lead")).toBe("ok");
    expect(await check(w, "grandchild")).toBe("target_out_of_scope");
    expect(await check(w, "stranger")).toBe("target_out_of_scope");
    expect(await check(w, "chief")).toBe("target_out_of_scope");
  });

  it("refuses another user's bot, an archived bot and one that does not exist", async () => {
    const w = world();
    expect(await check(w, "someone")).toBe("target_unavailable");
    expect(await check(w, "retired")).toBe("target_unavailable");
    expect(await check(w, "nobody")).toBe("target_unavailable");
  });

  it("refuses a source that allows no bots, another member's source, and an unknown one", async () => {
    expect(await check(world({ source: { allowedBots: [] } }), "lead")).toBe("source_unavailable");
    expect(await check(world({ source: { userId: "user-2" } }), "lead")).toBe("source_unavailable");
    expect(await check(world({ source: { spaceId: "space-2" } }), "lead")).toBe(
      "source_unavailable",
    );
    expect(await check(world({ source: { name: "elsewhere" } }), "lead")).toBe(
      "source_unavailable",
    );
  });

  it("refuses a use or an origin the source does not allow", async () => {
    expect(await check(world({ source: { allowedUses: ["mcp_credential"] } }), "lead")).toBe(
      "use_not_allowed",
    );
    expect(await check(world(), "lead", RUN, "https://elsewhere.example.test")).toBe(
      "origin_not_allowed",
    );
    expect(await check(world(), "lead", RUN, "https://hub.example.test:8443")).toBe("ok");
  });
});

describe("prepareSecretWiring", () => {
  it("refuses every rule before writing an audit row or opening a connection", async () => {
    const cases: Array<[string, () => ReturnType<typeof world>, SecretWiringRun?, string?]> = [
      ["helper_call", () => world(), { ...RUN, helper: true }],
      ["feature_off", () => world({ noSources: true })],
      ["run_not_watched", () => world(), { ...RUN, watched: false }],
      ["target_out_of_scope", () => world(), RUN, "grandchild"],
      ["target_unavailable", () => world(), RUN, "someone"],
      ["source_unavailable", () => world({ source: { allowedBots: [] } })],
      ["use_not_allowed", () => world({ source: { allowedUses: ["mcp_credential"] } })],
    ];
    for (const [reason, make, run = RUN, target = "lead"] of cases) {
      const w = withStore(make());
      const result = await prepareSecretWiring(
        w.deps,
        run,
        "set_child_webhook_secret",
        webhookArgs(target),
      );
      expect(result, reason).toMatchObject({ ok: false, reason });
      expect(w.started(), reason).toEqual([]);
      expect(w.reader, reason).not.toHaveBeenCalled();
      expect(
        w.state.securityEvents.map((row) => row.type),
        reason,
      ).toEqual(["secret_ref.refused"]);
    }
  });

  it("refuses a second card for the same bot and slot while one waits", async () => {
    const w = world();
    w.failures.pending = true;
    expect(
      await prepareSecretWiring(w.deps, RUN, "set_child_webhook_secret", webhookArgs()),
    ).toMatchObject({ reason: "pending_card" });
    expect(w.reader).not.toHaveBeenCalled();
  });

  it("refuses without reading when the audit row cannot be written", async () => {
    const w = world();
    w.failures.audit = true;
    expect(
      await prepareSecretWiring(w.deps, RUN, "set_child_webhook_secret", webhookArgs()),
    ).toMatchObject({ ok: false, reason: "audit_unavailable" });
    expect(w.reader).not.toHaveBeenCalled();
  });

  it("refuses the eleventh preview read in an hour, without reading", async () => {
    const w = world();
    for (let index = 0; index < 10; index++) {
      w.state.securityEvents.push({
        type: "secret_source.read",
        userId: "user-1",
        createdAt: new Date(),
        metadata: { actorBotId: "chief", phase: "preview", outcome: "started" },
      });
    }
    expect(
      await prepareSecretWiring(w.deps, RUN, "set_child_webhook_secret", webhookArgs()),
    ).toMatchObject({ reason: "rate_limit" });
    expect(w.reader).not.toHaveBeenCalled();
  });

  it("shows length and fingerprint on the card, writes nothing, and audits the read first", async () => {
    const w = withStore(world());
    const prepared = await prepareSecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      webhookArgs(),
    );
    expect(prepared).toMatchObject({
      ok: true,
      canonical: { botId: "lead", length: SENTINEL.length, replaces: false },
      summary: { title: "Set the webhook key of Lead?" },
    });
    if (!prepared.ok) return;
    expect(prepared.summary.lines).toContain(`Length: ${SENTINEL.length} bytes`);
    expect(prepared.summary.lines.join("\n")).not.toContain("Git");
    expect(w.state.secrets).toEqual([]);
    expect(w.redacted).toEqual([SENTINEL]);
    expect(w.state.securityEvents.map((row) => [row.type, (row.metadata as Row).outcome])).toEqual([
      ["secret_source.read", "started"],
      ["secret_source.read", "ok"],
    ]);
    expectNoValue(prepared, w.state.securityEvents, sink.events);
  });

  it("warns on the card that replacing a key breaks Git deliveries", async () => {
    const w = world();
    w.seedWebhookKey("lead", OTHER_VALUE);
    const prepared = await prepareSecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      webhookArgs(),
    );
    expect(prepared.ok && prepared.summary.lines).toContain(
      "This key also signs Lead's Git deliveries. They will be refused until the Git webhook uses the new key.",
    );
  });

  it("refuses to replace the key of a bot with a Git routine, but sets a first one", async () => {
    const w = world();
    w.state.routines.push({ botId: "lead", githubEnabled: true });
    expect(
      (await prepareSecretWiring(w.deps, RUN, "set_child_webhook_secret", webhookArgs())).ok,
    ).toBe(true);
    w.seedWebhookKey("lead", OTHER_VALUE);
    expect(
      await prepareSecretWiring(w.deps, RUN, "set_child_webhook_secret", webhookArgs()),
    ).toMatchObject({ ok: false, reason: "git_deliveries" });
  });

  it("refuses a short value with its reason only, and says it must be rotated first", async () => {
    const w = withStore(world());
    const result = await prepareSecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      webhookArgs("lead", "short.webhook-secret"),
    );
    expect(result).toEqual({
      ok: false,
      reason: "too_short",
      message: expect.stringContaining("rotated"),
    });
    const metadata = w.state.securityEvents.map((row) => row.metadata as Row);
    expect(metadata.some((row) => "fingerprint" in row || "length" in row)).toBe(false);
    expect(w.redacted).toEqual([]);
  });

  it("takes MCP credentials by reference only", async () => {
    const w = world();
    for (const args of [
      mcpArgs({ secret: SENTINEL }),
      mcpArgs({ headers: { Authorization: SENTINEL } }),
      mcpArgs({ secret_ref: { source: "hub", key: "agent-tokens/lead" } }),
      mcpArgs({ header_refs: undefined }),
    ]) {
      expect(await prepareSecretWiring(w.deps, RUN, "wire_child_mcp_server", args)).toMatchObject({
        ok: false,
        reason: "invalid_request",
      });
    }
    expect(w.reader).not.toHaveBeenCalled();
  });

  it("builds the MCP card from the header reference, and writes no row", async () => {
    const w = world();
    const prepared = await prepareSecretWiring(w.deps, RUN, "wire_child_mcp_server", mcpArgs());
    expect(prepared).toMatchObject({
      ok: true,
      canonical: { botId: "lead", slug: "session-hub", slotName: "Authorization", header: true },
    });
    if (!prepared.ok) return;
    expect(prepared.summary.lines).toContain("Origin: https://hub.example.test:8443");
    expect(prepared.summary.lines).toContain("Only Lead gets this server.");
    expect([w.state.secrets, w.state.servers, w.state.assignments]).toEqual([[], [], []]);
    expectNoValue(prepared);
  });

  it("refuses an MCP name already taken, before reading", async () => {
    const w = world();
    w.state.servers.push({ id: "server-0", slug: "session-hub", userId: "user-1" });
    expect(
      await prepareSecretWiring(w.deps, RUN, "wire_child_mcp_server", mcpArgs()),
    ).toMatchObject({ reason: "name_taken" });
    expect(w.reader).not.toHaveBeenCalled();
  });
});

describe("applySecretWiring", () => {
  async function approved(
    w: ReturnType<typeof world>,
    name: Parameters<typeof prepareSecretWiring>[2],
    args: Record<string, unknown>,
  ) {
    const prepared = await prepareSecretWiring(w.deps, RUN, name, args);
    if (!prepared.ok) throw new Error(prepared.reason);
    return prepared.canonical;
  }

  it("sets the approved webhook key with one more read", async () => {
    const w = withStore(world());
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    const result = await applySecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      canonical,
      CONTEXT,
    );
    expect(result).toMatchObject({ ok: true, configured: true, botId: "lead" });
    expect(result).not.toHaveProperty("warning");
    expect(w.reader).toHaveBeenCalledTimes(2);
    const key = w.bots.get("lead")!.webhookSecretId!;
    const row = w.state.secrets.find((secret) => secret.id === key)!;
    expect(w.vault.get(String(row.ciphertext))).toBe(SENTINEL);
    expect(w.state.securityEvents.map((event) => event.type)).toContain("credential.changed");
    expectNoValue(result, canonical, w.state.securityEvents, sink.events);
  });

  it("replaces a key and carries the Git warning in the result", async () => {
    const w = world();
    w.seedWebhookKey("lead", OTHER_VALUE);
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    const result = await applySecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      canonical,
      CONTEXT,
    );
    expect(result).toMatchObject({ replaced: true, warning: expect.stringContaining("Git") });
    expect(w.state.secrets.some((secret) => secret.id === "secret-seed-lead")).toBe(false);
  });

  it("refuses to replace when a Git routine appeared after the card", async () => {
    const w = world();
    w.seedWebhookKey("lead", OTHER_VALUE);
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    w.state.routines.push({ botId: "lead", githubEnabled: true });
    expect(
      await applySecretWiring(w.deps, RUN, "set_child_webhook_secret", canonical, CONTEXT),
    ).toMatchObject({ reason: "git_deliveries" });
    expect(w.bots.get("lead")!.webhookSecretId).toBe("secret-seed-lead");
  });

  it("writes nothing when the value changed since the card", async () => {
    const files = { ...FILES };
    const w = world({ files });
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    files["lead.webhook-secret"] = OTHER_VALUE;
    expect(
      await applySecretWiring(w.deps, RUN, "set_child_webhook_secret", canonical, CONTEXT),
    ).toMatchObject({ reason: "value_changed" });
    expect(w.state.secrets).toEqual([]);
  });

  it("reads nothing when the source was removed or narrowed while the card waited", async () => {
    const w = world();
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    for (const [deps, reason] of [
      [{ ...w.deps, secretSources: undefined }, "feature_off"],
      [
        {
          ...w.deps,
          secretSources: createSecretSources([{ ...SOURCE, allowedTargets: [] }], w.reader),
        },
        "target_out_of_scope",
      ],
    ] as const) {
      w.reader.mockClear();
      expect(
        await applySecretWiring(deps, RUN, "set_child_webhook_secret", canonical, CONTEXT),
      ).toMatchObject({ reason });
      expect(w.reader).not.toHaveBeenCalled();
    }
    expect(w.state.secrets).toEqual([]);
  });

  it("refuses at apply when the audit log is down, without reading", async () => {
    const w = world();
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    w.failures.audit = true;
    w.reader.mockClear();
    expect(
      await applySecretWiring(w.deps, RUN, "set_child_webhook_secret", canonical, CONTEXT),
    ).toMatchObject({ reason: "audit_unavailable" });
    expect(w.reader).not.toHaveBeenCalled();
  });

  it("leaves a key that already holds the value alone, and never shows the stored one", async () => {
    const w = withStore(world());
    w.seedWebhookKey("lead", SENTINEL);
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    const result = await applySecretWiring(
      w.deps,
      RUN,
      "set_child_webhook_secret",
      canonical,
      CONTEXT,
    );
    expect(result).toMatchObject({ ok: true, unchanged: true });
    expect(w.bots.get("lead")!.webhookSecretId).toBe("secret-seed-lead");
    expect(
      w.state.securityEvents.some((row) => (row.metadata as Row).outcome === "already_set"),
    ).toBe(true);
    expectNoValue(result, w.state.securityEvents, sink.events);
  });

  it("creates the credential, the server and the target's assignment, never the caller's", async () => {
    const w = withStore(world());
    const canonical = await approved(w, "wire_child_mcp_server", mcpArgs());
    const result = await applySecretWiring(
      w.deps,
      RUN,
      "wire_child_mcp_server",
      canonical,
      CONTEXT,
    );
    expect(result).toMatchObject({ ok: true, botId: "lead", serverId: "server-1" });
    expect(w.state.assignments).toEqual([expect.objectContaining({ botId: "lead" })]);
    expect(w.state.servers).toEqual([
      expect.objectContaining({ slug: "session-hub", headers: { Authorization: true } }),
    ]);
    const blob = JSON.parse(w.vault.get(String(w.state.secrets[0]!.ciphertext))!);
    expect(blob.headers).toEqual({ Authorization: `Bearer ${SENTINEL}` });
    expect(w.state.securityEvents.map((row) => row.type)).toEqual(
      expect.arrayContaining(["credential.created", "bot.mcp_server.assigned"]),
    );
    expectNoValue(result, w.state.securityEvents, sink.events);
  });

  it("leaves no row behind when the transaction fails", async () => {
    const w = world();
    const canonical = await approved(w, "wire_child_mcp_server", mcpArgs());
    w.failures.assignment = true;
    await expect(
      applySecretWiring(w.deps, RUN, "wire_child_mcp_server", canonical, CONTEXT),
    ).rejects.toThrow("forced failure");
    expect([w.state.secrets, w.state.servers, w.state.assignments]).toEqual([[], [], []]);
  });

  it("returns a retried apply as done, and refuses a name taken by another value", async () => {
    const w = world();
    const canonical = await approved(w, "wire_child_mcp_server", mcpArgs());
    await applySecretWiring(w.deps, RUN, "wire_child_mcp_server", canonical, CONTEXT);
    const again = await applySecretWiring(w.deps, RUN, "wire_child_mcp_server", canonical, CONTEXT);
    expect(again).toMatchObject({ ok: true, unchanged: true, serverId: "server-1" });
    expect(w.state.servers).toHaveLength(1);
    w.vault.set(
      String(w.state.secrets[0]!.ciphertext),
      JSON.stringify({ headers: { Authorization: `Bearer ${OTHER_VALUE}` } }),
    );
    const taken = await applySecretWiring(w.deps, RUN, "wire_child_mcp_server", canonical, CONTEXT);
    expect(taken).toMatchObject({ reason: "name_taken" });
    expectNoValue(again, taken);
  });

  it("is refused when a helper replays it", async () => {
    const w = world();
    const canonical = await approved(w, "set_child_webhook_secret", webhookArgs());
    const result = await applySecretWiring(
      w.deps,
      { ...RUN, helper: true },
      "set_child_webhook_secret",
      canonical,
      CONTEXT,
    );
    expect(isRefused(result) && result.reason).toBe("helper_call");
  });
});
