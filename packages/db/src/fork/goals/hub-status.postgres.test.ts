import { HubObserverTaskSchema } from "@rakazo/contracts/fork";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../database/client.js";
import { createDb } from "../../database/client.js";
import { runAsSystem, runAsTenant } from "../../database/row-security.js";
import {
  hubTaskStatusRow,
  pruneHubTaskStatuses,
  readCachedHubTaskKeys,
  readHubFeedCursor,
  readHubTaskStatuses,
  saveHubFeedCursor,
  saveHubTaskStatuses,
} from "./hub-status-repository.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const ORIGIN = "https://hub.example.test";

describePostgres("fork hub status cache (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ids = {
    organizationId: `hub-status-org-${suffix}`,
    spaceId: `hub-status-space-${suffix}`,
    otherSpaceId: `hub-status-space-2-${suffix}`,
    userId: `hub-status-user-${suffix}`,
  };
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let savedCursor: string | null = null;
  const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  const row = (input: Record<string, unknown>) =>
    hubTaskStatusRow(HubObserverTaskSchema.parse(input), ORIGIN);
  const save = (spaceId: string, input: Record<string, unknown>) =>
    system(() =>
      saveHubTaskStatuses(prisma, [{ spaceId, taskId: String(input.id), row: row(input) }]),
    );

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    await system(async () => {
      savedCursor = await readHubFeedCursor(prisma);
      await prisma.organization.create({
        data: {
          id: ids.organizationId,
          name: "Org",
          slug: ids.organizationId,
          createdAt: new Date(),
        },
      });
      for (const spaceId of [ids.spaceId, ids.otherSpaceId])
        await prisma.space.create({
          data: { id: spaceId, organizationId: ids.organizationId, name: spaceId },
        });
      await prisma.user.create({
        data: {
          id: ids.userId,
          name: "u",
          email: `${ids.userId}@rakazo.test`,
          emailVerified: false,
        },
      });
    });
  });

  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await saveHubFeedCursor(prisma, savedCursor);
      await prisma.organization.deleteMany({ where: { id: ids.organizationId } });
      await prisma.user.deleteMany({ where: { id: ids.userId } });
    });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("caches a task, keeps a newer row against an older changeSeq, and signals only real changes", async () => {
    const task = { id: "T-101", state: "queued", willStart: true, changeSeq: 5 };
    expect(await save(ids.spaceId, task)).toEqual(new Set([ids.spaceId]));
    // The same status again (a push with no visible change) refreshes the row but signals nothing.
    expect(await save(ids.spaceId, task)).toEqual(new Set());
    expect(await save(ids.spaceId, { ...task, state: "running", changeSeq: 4 })).toEqual(new Set());
    expect(
      await save(ids.spaceId, {
        ...task,
        state: "running",
        sessions: [{ id: "s-1", state: "running" }],
        gate: { ok: null, tasks: [{ id: "T-102", kind: "review", state: "running" }] },
        url: "/backlog",
        changeSeq: 6,
      }),
    ).toEqual(new Set([ids.spaceId]));

    const cached = await system(() => readHubTaskStatuses(prisma, ids.spaceId, ["T-101", "T-404"]));
    expect([...cached.keys()]).toEqual(["T-101"]);
    expect(cached.get("T-101")).toMatchObject({
      state: "running",
      runningSessions: 1,
      gateRunning: 1,
      willStart: true,
      url: `${ORIGIN}/backlog`,
    });
  });

  it("marks a task unknown and keeps its changeSeq when a batch read has none", async () => {
    await save(ids.spaceId, { id: "T-201", state: "running", changeSeq: 8 });
    await save(ids.spaceId, { id: "T-201", state: "unknown" });
    const stored = await system(() =>
      prisma.forkHubTaskStatus.findUnique({
        where: { spaceId_taskId: { spaceId: ids.spaceId, taskId: "T-201" } },
      }),
    );
    expect(stored).toMatchObject({ state: "unknown", changeSeq: 8n, runningSessions: 0 });
  });

  it("keeps a changeSeq past 32 bits exact and orders by it", async () => {
    const big = 2 ** 40;
    await save(ids.spaceId, { id: "T-501", state: "running", changeSeq: big });
    expect(await save(ids.spaceId, { id: "T-501", state: "queued", changeSeq: big - 1 })).toEqual(
      new Set(),
    );
    const [key] = await system(() => readCachedHubTaskKeys(prisma, ["T-501"]));
    expect(key).toMatchObject({ state: "running", changeSeq: big });
  });

  it("confirms a cached row with a later complete feed read", async () => {
    await save(ids.spaceId, { id: "T-601", state: "running", changeSeq: 1 });
    const later = new Date(Date.now() + 60_000);
    await system(() => saveHubFeedCursor(prisma, "c", later));
    const cached = await system(() => readHubTaskStatuses(prisma, ids.spaceId, ["T-601"]));
    expect(cached.get("T-601")?.confirmedAt).toEqual(later);
  });

  it("shows a Space only its own cached rows", async () => {
    await save(ids.otherSpaceId, { id: "T-301", state: "running", changeSeq: 1 });
    const own = await runAsTenant({ spaceId: ids.spaceId, userId: ids.userId }, () =>
      readHubTaskStatuses(prisma, ids.otherSpaceId, ["T-301"]),
    );
    expect(own.size).toBe(0);
  });

  it("prunes rows no goal links any more", async () => {
    await save(ids.spaceId, { id: "T-401", state: "running", changeSeq: 1 });
    await system(() =>
      pruneHubTaskStatuses(
        prisma,
        new Map([
          ["T-101", new Set([ids.spaceId])],
          ["T-201", new Set([ids.spaceId])],
          ["T-301", new Set([ids.otherSpaceId])],
          ["T-501", new Set([ids.spaceId])],
          ["T-601", new Set([ids.spaceId])],
        ]),
      ),
    );
    const left = await system(() =>
      prisma.forkHubTaskStatus.findMany({
        where: { spaceId: { in: [ids.spaceId, ids.otherSpaceId] } },
        select: { taskId: true },
        orderBy: { taskId: "asc" },
      }),
    );
    expect(left.map((entry) => entry.taskId)).toEqual([
      "T-101",
      "T-201",
      "T-301",
      "T-501",
      "T-601",
    ]);
  });

  it("stores the feed cursor verbatim", async () => {
    await system(() => saveHubFeedCursor(prisma, "opaque:a/b+c=="));
    expect(await system(() => readHubFeedCursor(prisma))).toBe("opaque:a/b+c==");
    await system(() => saveHubFeedCursor(prisma, null));
    expect(await system(() => readHubFeedCursor(prisma))).toBeNull();
  });

  it("drops a Space's cached rows with the Space", async () => {
    await system(() => prisma.space.delete({ where: { id: ids.otherSpaceId } }));
    expect(
      await system(() => prisma.forkHubTaskStatus.count({ where: { spaceId: ids.otherSpaceId } })),
    ).toBe(0);
  });
});
