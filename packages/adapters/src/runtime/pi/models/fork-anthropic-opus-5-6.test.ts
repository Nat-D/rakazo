import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { connectedModelChoices } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { resolveRuntimeModel } from "../pi-runtime-models.js";
import { reliableModelStream } from "../stream/pi-runtime-stream.js";
import { ANTHROPIC_OPUS_5_6_ID, registerAnthropicOpus56 } from "./fork-anthropic-opus-5-6.js";
import { listAvailablePiCatalog } from "./pi-catalog-availability.js";
import { applyPiModelCompatibility } from "./pi-model-compat.js";
import { offeredCatalog } from "./pi-models.js";

const provider = "anthropic";
const id = ANTHROPIC_OPUS_5_6_ID;

describe("claude-opus-5-6 on anthropic", () => {
  it("is offered for API-key and subscription connections", () => {
    for (const authKind of ["api_key", "oauth"] as const) {
      const catalog = offeredCatalog(listAvailablePiCatalog({ [provider]: authKind }));
      const entry = catalog.find((e) => e.provider === provider && e.id === id);
      expect(entry).toMatchObject({ label: "Claude Opus 5.6", reasoning: true, images: true });
      const choices = connectedModelChoices(
        [
          {
            id: "c",
            provider,
            label: "Anthropic",
            authKind,
            modelId: "claude-opus-5-5",
            secretId: "s",
            userPreferences: [],
          },
        ] as never,
        catalog,
      );
      expect(choices.filter((c) => c.modelId === id)).toHaveLength(1);
    }
  });

  it("matches the 5.5 entry apart from id and name, and keeps 5.5", () => {
    const models = applyPiModelCompatibility(builtinModels());
    const five5 = models.getModel(provider, "claude-opus-5-5")!;
    const five6 = models.getModel(provider, id)!;
    expect(five5).toBeDefined();
    expect({ ...five6, id: five5.id, name: five5.name }).toEqual(five5);
    expect(five6.name).toBe("Claude Opus 5.6");
  });

  it("dispatches the exact model id with no substitution", async () => {
    const resolved = resolveRuntimeModel({ provider, id });
    expect(resolved.model).toMatchObject({ id, provider, api: "anthropic-messages" });
    let sent: { model?: string } | undefined;
    const stream = reliableModelStream(
      resolved.models,
      resolved.model!,
      { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
      {
        maxRetries: 0,
        apiKey: "sk-ant-fixture",
        fetch: async (_url, init) => {
          sent = JSON.parse(String(init?.body));
          return Response.json({ error: { message: "fixture end" } }, { status: 400 });
        },
      },
      undefined,
      () => "sk-ant-fixture",
    );
    await stream.result();
    expect(sent?.model).toBe(id);
  });

  it("is idempotent when the catalog already has it", () => {
    const models = applyPiModelCompatibility(builtinModels());
    const before = models.getProvider(provider)!.getModels();
    registerAnthropicOpus56(models);
    registerAnthropicOpus56(models);
    const after = models.getProvider(provider)!.getModels();
    expect(after.filter((m) => m.id === id)).toHaveLength(1);
    expect(after).toHaveLength(before.length);
  });

  it("leaves a catalog that natively lists it untouched", () => {
    const models = builtinModels();
    const native = { ...models.getModel(provider, "claude-opus-5-5")!, id, name: "native" };
    const endpoint = models.getProvider(provider)!;
    models.setProvider({ ...endpoint, getModels: () => [...endpoint.getModels(), native] });
    registerAnthropicOpus56(models);
    expect(models.getModel(provider, id)?.name).toBe("native");
  });

  it("still rejects unknown ids and never substitutes another model", () => {
    for (const unknown of ["claude-opus-5-7", "claude-opus-5-6-preview"]) {
      expect(listAvailablePiCatalog({ [provider]: "api_key" }).some((e) => e.id === unknown)).toBe(
        false,
      );
      expect(
        applyPiModelCompatibility(builtinModels()).getModel(provider, unknown),
      ).toBeUndefined();
      expect(resolveRuntimeModel({ provider, id: unknown }).model?.id).not.toBe(id);
    }
  });
});
