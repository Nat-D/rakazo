import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import type { SecretReadClaim } from "./secret-reads.js";
import { claimSecretRead } from "./secret-reads.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("claimSecretRead (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  let raw: PrismaClient;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  const claim = (userId: string, overrides: Partial<SecretReadClaim> = {}): SecretReadClaim => ({
    userId,
    spaceId: "space-1",
    actorBotId: `${userId}-chief`,
    targetBotId: "lead",
    runId: "run-1",
    sourceName: "hub",
    refKey: "lead.webhook-secret",
    slotName: "webhook",
    phase: "preview",
    ...overrides,
  });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    raw = db.prisma;
    prisma = asSystem(db.prisma);
    close = async () => {
      await prisma.securityEvent.deleteMany({ where: { userId: { startsWith: suffix } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => close?.());

  it("writes the started row before a read, and refuses the eleventh preview in an hour", async () => {
    const userId = `${suffix}-hour`;
    for (let index = 0; index < 10; index++) {
      expect(await claimSecretRead(raw, claim(userId))).toEqual({ ok: true });
    }
    expect(await claimSecretRead(raw, claim(userId))).toEqual({ ok: false, reason: "rate_limit" });
    // An apply read is always logged, and never refused by the preview limit.
    expect(await claimSecretRead(raw, claim(userId, { phase: "apply" }))).toEqual({ ok: true });
    const rows = await prisma.securityEvent.findMany({
      where: { userId, type: "secret_source.read" },
    });
    expect(rows).toHaveLength(11);
    expect(rows[0]!.metadata).toMatchObject({ outcome: "started", sourceName: "hub" });
  });

  it("lets only one of two calls at the limit through", async () => {
    const userId = `${suffix}-race`;
    for (let index = 0; index < 9; index++) await claimSecretRead(raw, claim(userId));
    const both = await Promise.all([
      claimSecretRead(raw, claim(userId)),
      claimSecretRead(raw, claim(userId)),
    ]);
    expect(both.filter((result) => result.ok)).toHaveLength(1);
  });

  it("refuses the owner's thirty-first preview in a day, across their bots", async () => {
    const userId = `${suffix}-day`;
    for (let index = 0; index < 30; index++) {
      await claimSecretRead(raw, claim(userId, { actorBotId: `${userId}-bot-${index}` }));
    }
    expect(await claimSecretRead(raw, claim(userId, { actorBotId: `${userId}-new` }))).toEqual({
      ok: false,
      reason: "rate_limit",
    });
  });
});
