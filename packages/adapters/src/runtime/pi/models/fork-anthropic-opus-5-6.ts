import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";

export const ANTHROPIC_OPUS_5_6_ID = "claude-opus-5-6";
const BASE_ID = "claude-opus-5-5";

// Pi 1.7.0's catalog stops at Opus 5.5. Pi 1.11.0 lists 5.6 as a copy of 5.5 with a new id and
// name, so register that copy here. A no-op once the bundled catalog has the id (after a Pi bump).
export function registerAnthropicOpus56(models: MutableModels) {
  const endpoint = models.getProvider?.("anthropic");
  if (!endpoint) return;
  const current = endpoint.getModels();
  const base = current.find((model) => model.id === BASE_ID);
  if (!base || current.some((model) => model.id === ANTHROPIC_OPUS_5_6_ID)) return;
  const opus: Model<Api> = { ...base, id: ANTHROPIC_OPUS_5_6_ID, name: "Claude Opus 5.6" };
  models.setProvider({
    ...endpoint,
    getModels: () => [...current, opus],
    getAllModels: () => [...(endpoint.getAllModels?.() ?? current), opus],
  });
}
