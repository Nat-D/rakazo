import { zstdDecompressSync } from "node:zlib";
import { connectedModelChoices } from "@rakazo/core";
import { expect, it, vi } from "vitest";
import { parseModelSecret, serializeModelSecret } from "../../../models/model-secret.js";
import { resolveConnectedRunModel } from "../../../runs/turn/run-model.js";
import { resolveRuntimeModel } from "../pi-runtime-models.js";
import { reliableModelStream } from "../stream/pi-runtime-stream.js";
import {
  listAvailablePiCatalog,
  UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
} from "./pi-catalog-availability.js";
import {
  applyCodexLiveCatalog,
  CodexCatalogCache,
  codexLiveCatalogsForSpace,
  resolveCodexOAuthDefaultModel,
} from "./pi-codex-catalog.js";
import { offeredCatalog } from "./pi-models.js";

const provider = "openai-codex";
const id = "gpt-6.3-astra";
const previous = "gpt-6.2-astra";
const scope = { userId: "user", spaceId: "space" };
const connection = {
  id: "connection",
  provider,
  label: "ChatGPT",
  authKind: "oauth",
  modelId: previous,
  secretId: "secret",
  userPreferences: [],
};

async function fixture(eligible: boolean | "offline", saved = previous) {
  const accountId = "acct_test";
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  const access = `fake.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fake`;
  const plaintext = serializeModelSecret({
    kind: "oauth",
    credential: {
      type: "oauth",
      accountId,
      access,
      refresh: "fake",
      expires: Date.now() + 3_600_000,
    },
  });
  const row = { id: connection.secretId, ciphertext: "fixture" };
  const fetchCatalog = vi.fn(async (url: RequestInfo | URL) => {
    if (eligible === "offline") return new Response(null, { status: 503 });
    const current = new URL(String(url)).searchParams.get("client_version") === "0.177.1";
    const slugs = current && eligible ? [previous, id] : [previous];
    return Response.json({
      models: slugs.map((slug) => ({
        slug,
        visibility: "list",
        supported_in_api: true,
        context_window: 250_000,
        input_modalities: ["text", "image"],
        supported_reasoning_levels: [{ effort: "high" }],
      })),
    });
  });
  const codexCatalog = new CodexCatalogCache({ enabled: true, fetch: fetchCatalog });
  const deps = {
    billingEnabled: false,
    codexCatalog,
    secretStore: { load: async () => plaintext },
    prisma: {
      secret: { findMany: async () => [row], findFirst: async () => row },
      userModelCredential: { findFirst: async () => connection },
    },
  } as unknown as Parameters<typeof resolveConnectedRunModel>[0];
  const auth = {
    byProvider: { [provider]: "oauth" as const },
    byModel: {},
    secretIdByProvider: { [provider]: row.id },
  };
  const live = await codexLiveCatalogsForSpace(
    deps.prisma,
    deps.secretStore,
    scope,
    auth,
    codexCatalog,
  );
  const catalog = offeredCatalog(
    applyCodexLiveCatalog(listAvailablePiCatalog(auth.byProvider), auth, live),
  );
  const choices = connectedModelChoices([{ ...connection, modelId: saved }], catalog);
  const select = (modelId: string) =>
    resolveConnectedRunModel(deps, scope, provider, modelId, undefined, true, null, connection.id);
  const connectDefault = () =>
    resolveCodexOAuthDefaultModel(codexCatalog, scope.userId, parseModelSecret(plaintext), id);
  return { choices, select, fetchCatalog, connectDefault };
}

it("dispatches the subscription pick through Codex with the exact listed Astra id", async () => {
  const { choices, select, fetchCatalog } = await fixture(true);
  const matches = choices.filter((choice) => choice.modelId === id);
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ provider, modelLabel: "GPT-6.3 Astra" });
  const selected = await select(matches[0]!.modelId);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  const resolved = resolveRuntimeModel(selected);
  expect(resolved.models.getModel(provider, id)).toMatchObject({
    id,
    api: "openai-codex-responses",
    thinkingLevelMap: { minimal: null },
  });
  expect(resolved.model).toMatchObject({ id, provider, contextWindow: 250_000 });
  let sent: unknown;
  const stream = reliableModelStream(
    resolved.models,
    resolved.model!,
    { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
    {
      maxRetries: 0,
      fetch: async (_url, init) => {
        const raw = init?.body;
        sent = JSON.parse(
          typeof raw === "string"
            ? raw
            : zstdDecompressSync(
                raw instanceof ArrayBuffer ? new Uint8Array(raw) : (raw as Uint8Array),
              ).toString(),
        );
        return Response.json({ error: { message: "fixture end" } }, { status: 400 });
      },
    },
    undefined,
    () => resolved.credentials?.accessToken,
  );
  await stream.result();
  expect(sent).toMatchObject({ model: id });
});

it("omits unlisted Astra and rejects a stale selection without substituting 6.2", async () => {
  const { choices, select, connectDefault } = await fixture(false, id);
  expect(choices.map((choice) => choice.modelId)).toEqual([previous]);
  await expect(connectDefault()).resolves.toBe(id);
  await expect(select(id)).rejects.toThrow(UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE);
});

it("does not advertise compatibility as entitlement when discovery fails", async () => {
  const { choices, select } = await fixture("offline");
  expect(choices.map((choice) => choice.modelId)).not.toContain(id);
  await expect(select(id)).rejects.toThrow(UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE);
});
