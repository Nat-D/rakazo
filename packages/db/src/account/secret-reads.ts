import type { PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import {
  forwardSecurityEvent,
  logSecurityEvent,
  recordSecurityEvent,
  securityEventRow,
} from "./security-events.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Preview reads one managing bot may start in an hour, and one owner in a day. */
export const SECRET_PREVIEW_READS_PER_BOT_HOUR = 10;
export const SECRET_PREVIEW_READS_PER_OWNER_DAY = 30;

export type SecretReadPhase = "preview" | "apply";

export type SecretReadClaim = {
  userId: string;
  spaceId: string;
  actorBotId: string;
  targetBotId: string;
  runId: string;
  sourceName: string;
  refKey: string;
  /** For an MCP header, the header's name; "secret" for the bearer slot, "webhook" for a key. */
  slotName: string;
  phase: SecretReadPhase;
};

/**
 * Record a `secret_source.read` row with `outcome: "started"` before a value is read, so no read
 * goes unlogged or uncounted. A preview read is refused once the owner or the managing bot is at its
 * limit; an owner-wide advisory lock makes the count and the insert one step, so two calls at the
 * limit cannot both pass. Throws if the row cannot be written: the caller must then not read.
 */
export async function claimSecretRead(
  prisma: PrismaClient,
  claim: SecretReadClaim,
  now = new Date(),
): Promise<{ ok: true } | { ok: false; reason: "rate_limit" }> {
  const event = securityEventRow({
    type: "secret_source.read",
    userId: claim.userId,
    spaceId: claim.spaceId,
    metadata: {
      actorBotId: claim.actorBotId,
      targetBotId: claim.targetBotId,
      runId: claim.runId,
      sourceName: claim.sourceName,
      refKey: claim.refKey,
      slotName: claim.slotName,
      phase: claim.phase,
      outcome: "started",
    },
  });
  const limited = await runAsSystem("count and record a secret source read", () =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`secret-source-read:${claim.userId}`}, 0))::text AS "lock"`;
      if (claim.phase === "preview") {
        const started = {
          type: "secret_source.read",
          userId: claim.userId,
          AND: [
            { metadata: { path: ["phase"], equals: "preview" } },
            { metadata: { path: ["outcome"], equals: "started" } },
          ],
        };
        const [byOwner, byBot] = await Promise.all([
          tx.securityEvent.count({
            where: { ...started, createdAt: { gt: new Date(now.getTime() - DAY_MS) } },
          }),
          tx.securityEvent.count({
            where: {
              ...started,
              AND: [
                ...started.AND,
                { metadata: { path: ["actorBotId"], equals: claim.actorBotId } },
              ],
              createdAt: { gt: new Date(now.getTime() - HOUR_MS) },
            },
          }),
        ]);
        if (
          byOwner >= SECRET_PREVIEW_READS_PER_OWNER_DAY ||
          byBot >= SECRET_PREVIEW_READS_PER_BOT_HOUR
        )
          return true;
      }
      await tx.securityEvent.create({ data: { ...event, createdAt: now } });
      return false;
    }),
  );
  if (limited) {
    await recordSecurityEvent({
      type: "rate_limit.hit",
      userId: claim.userId,
      spaceId: claim.spaceId,
      metadata: { limit: "secret_source.read", actorBotId: claim.actorBotId, runId: claim.runId },
    });
    return { ok: false, reason: "rate_limit" };
  }
  logSecurityEvent(event);
  await forwardSecurityEvent(event);
  return { ok: true };
}
