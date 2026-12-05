import type { PrismaClient } from "@rakazo/db";

type Row = Record<string, unknown> & { spaceId: string; taskId: string };
type Where = Record<string, unknown>;

function matches(row: Record<string, unknown>, where: Where | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Where[]).some((part) => matches(row, part));
    const value = row[key];
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      const c = condition as { in?: unknown[]; notIn?: unknown[]; lte?: number | bigint };
      if (c.in) return c.in.includes(value);
      if (c.notIn) return !c.notIn.includes(value);
      if (c.lte !== undefined)
        return (typeof value === "number" || typeof value === "bigint") && value <= c.lte;
    }
    return (value ?? null) === (condition ?? null);
  });
}

/**
 * The fork tables the hub sync touches, in memory, answering only the query shapes it uses.
 * Postgres behaviour is covered by `hub-status.postgres.test.ts` in the db package.
 */
export function fakeHubDb(seed: {
  items?: { id: string; spaceId: string; title?: string; notes?: string }[];
  links?: { itemId: string; hubTaskIds: string[] }[];
}) {
  const statuses: Row[] = [];
  const state = { cursor: null as string | null, feedReadAt: null as Date | null };
  const prisma = {
    scratchpadItem: {
      findMany: async () => (seed.items ?? []).map((item) => ({ title: "", notes: "", ...item })),
    },
    forkGoalLink: { findMany: async () => seed.links ?? [] },
    forkHubTaskStatus: {
      findMany: async ({ where }: { where?: Where } = {}) =>
        statuses.filter((row) => matches(row, where)).map((row) => ({ ...row })),
      updateMany: async ({ where, data }: { where: Where; data: Where }) => {
        const hit = statuses.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      create: async ({ data }: { data: Row }) => {
        statuses.push({ ...data });
        return data;
      },
      deleteMany: async ({ where }: { where: Where }) => {
        const before = statuses.length;
        for (let index = statuses.length - 1; index >= 0; index -= 1)
          if (matches(statuses[index]!, where)) statuses.splice(index, 1);
        return { count: before - statuses.length };
      },
    },
    forkHubObserverState: {
      findUnique: async () => ({ ...state }),
      upsert: async ({ update }: { update: Partial<typeof state> }) => {
        Object.assign(state, update);
        return {};
      },
    },
  };
  return { prisma: prisma as unknown as PrismaClient, statuses, state };
}
