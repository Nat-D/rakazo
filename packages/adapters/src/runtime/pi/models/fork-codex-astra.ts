import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";

export const CODEX_ASTRA_ID = "gpt-6.3-astra";

// Subscription portion of upstream #8598, until Pi ships a native Codex entry.
export function registerCodexAstra(models: MutableModels) {
  const endpoint = models.getProvider?.("openai-codex");
  if (!endpoint) return;
  const current = endpoint.getModels();
  const base = current.find((model) => model.id === "gpt-6.2-astra");
  if (!base || current.some((model) => model.id === CODEX_ASTRA_ID)) return;
  const astra: Model<Api> = {
    ...base,
    id: CODEX_ASTRA_ID,
    name: "GPT-6.3 Astra",
    thinkingLevelMap: { ...base.thinkingLevelMap, minimal: null },
    cost: {
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
    },
  };
  models.setProvider({
    ...endpoint,
    getModels: () => [...current, astra],
    getAllModels: () => [...(endpoint.getAllModels?.() ?? current), astra],
  });
}
