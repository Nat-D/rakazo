import type * as Db from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ToolCall } from "./run-tool-gate.js";
import { secretWiringTools } from "./run-tools-secret-wiring.js";

vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  appendEventInTransaction: vi.fn(async () => ({ seq: 7 })),
}));

const CARD = {
  kind: "ask",
  approvalEffectId: "effect-1",
  text: "Set the webhook key of Lead?",
  detail: "From: hub / lead.webhook-secret",
  status: "answered",
  actions: [
    { id: "allow", label: "Allow" },
    { id: "deny", label: "Deny" },
  ],
};

function handle(approved: boolean) {
  const update = vi.fn();
  const notify = vi.fn(async () => undefined);
  const message = { id: "message-1", blocks: [CARD] };
  const tx = { message: { findFirst: vi.fn(async () => message), update } };
  const ctx = {
    deps: {
      prisma: { $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) },
      events: { notify },
      // The deployment turned secret sources off after the card was posted.
      secretSources: undefined,
    },
    run: { trigger: "user", threadId: "thread-1", spaceId: "space-1", userId: "user-1" },
    fleetRun: { spaceId: "space-1", userId: "user-1", botId: "bot-1", runId: "run-1" },
    bot: { id: "bot-1" },
    source: { ownerStartedRun: true },
    context: { signal: new AbortController().signal },
  };
  const finish = vi.fn(async (result: unknown) => result);
  const call = {
    name: "set_child_webhook_secret",
    args: {
      botId: "lead",
      source: "hub",
      key: "lead.webhook-secret",
      length: 43,
      fingerprint: "0",
    },
    executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
    nextApprovedTool: approved ? "set_child_webhook_secret" : undefined,
    bypassApproval: false,
    claimedEffect: approved,
    applied: { effect: { id: "effect-1" } },
    finish,
  } as unknown as ToolCall;
  return {
    result: secretWiringTools.set_child_webhook_secret!(ctx as never, call),
    update,
    notify,
  };
}

describe("secret wiring handlers", () => {
  it("apply nothing without the owner's approval", async () => {
    const { result, update } = handle(false);
    await expect(result).resolves.toEqual({ error: "This needs the owner's approval." });
    expect(update).not.toHaveBeenCalled();
  });

  it("say on the approved card why nothing was applied", async () => {
    const { result, update, notify } = handle(true);
    await expect(result).resolves.toEqual({
      error: "Secret references are turned off on this server.",
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: {
        blocks: [
          {
            ...CARD,
            detail:
              "From: hub / lead.webhook-secret\n\nNot applied: Secret references are turned off on this server.",
          },
        ],
      },
    });
    expect(notify).toHaveBeenCalledWith("thread-1", 7);
  });
});
