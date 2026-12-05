import type { PrismaClient } from "@rakazo/db";
import { vi } from "vitest";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";

/** Turns hub status ingest on, so a goal's status can be set through its hub task. */
export const HUB_ENV = {
  FORK_FOCUS_BOARD: "on",
  HUB_OBSERVER_URL: "https://hub.example.test",
  HUB_OBSERVER_TOKEN: "hubobs_fake-token-for-tests-only-000",
};

type Row = Record<string, unknown>;
export type BoardBot = { id: string; spaceId: string; name: string; archived?: boolean };
export type BoardItem = {
  id: string;
  spaceId: string;
  botId: string;
  title: string;
  /** Minutes since the item last changed: the board orders by oldest progress within a status. */
  ageMinutes?: number;
  notes?: string;
  parked?: boolean;
  /** The bot's waiting-on-Nat mark (D21), set this many minutes ago. */
  waitingOnNat?: { reason: string; minutesAgo: number };
  /** Linked hub tasks and what the hub says of each. */
  hub?: {
    id: string;
    does: "needs_you" | "running" | "will_start" | "done" | "unknown";
    url?: string;
  }[];
};
export type BoardRun = { id: string; spaceId: string; botId: string; status: string };

/** Whether a row passes a Prisma `where` on the columns this fake keeps; other operators pass. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined || !(key in row)) return true;
    if (value === null) return row[key] === null;
    if (typeof value !== "object") return row[key] === value;
    if ("in" in value) return (value.in as unknown[]).includes(row[key]);
    if ("notIn" in value) return !(value.notIn as unknown[]).includes(row[key]);
    return true;
  });
}

/**
 * The tables the Focus board reads, filtered the way Postgres would on the columns that scope it
 * (Space, bot, archived, status, ids). Every `where` is recorded, so a test can check the scope.
 */
export function fakeBoardDb(fixture: { bots: BoardBot[]; items: BoardItem[]; runs?: BoardRun[] }) {
  const now = Date.now();
  const wheres: { table: string; where: Row }[] = [];
  const table = (name: string, rows: Row[]) => ({
    findMany: vi.fn(async ({ where }: { where?: Row } = {}) => {
      wheres.push({ table: name, where: where ?? {} });
      return rows.filter((row) => matches(row, where));
    }),
  });
  const bots = fixture.bots.map((bot) => ({
    id: bot.id,
    spaceId: bot.spaceId,
    name: bot.name,
    userId: "owner",
    archivedAt: bot.archived ? new Date(now) : null,
  }));
  const items = fixture.items.map((item) => ({
    id: item.id,
    spaceId: item.spaceId,
    botId: item.botId,
    title: item.title,
    notes: item.notes ?? "",
    status: item.parked ? "parked" : "open",
    updatedAt: new Date(now - (item.ageMinutes ?? 1) * 60_000),
  }));
  const links = fixture.items
    .filter((item) => item.hub?.length || item.waitingOnNat)
    .map((item) => ({
      itemId: item.id,
      spaceId: item.spaceId,
      botId: item.botId,
      hubTaskIds: (item.hub ?? []).map((task) => task.id),
      officeTaskId: null,
      officeTaskUrl: null,
      waitingOnNat: item.waitingOnNat?.reason ?? null,
      waitingOnNatSince: item.waitingOnNat
        ? new Date(now - item.waitingOnNat.minutesAgo * 60_000)
        : null,
      nudgePaused: false,
      nudgeGaveUpAt: null,
      lastRunId: null,
    }));
  const hubRows = fixture.items.flatMap((item) =>
    (item.hub ?? [])
      .filter((task) => task.does !== "unknown")
      .map((task) => ({
        spaceId: item.spaceId,
        taskId: task.id,
        state:
          task.does === "running"
            ? "running"
            : task.does === "will_start"
              ? "queued"
              : task.does === "done"
                ? "done"
                : "needs_input",
        needsHuman: task.does === "needs_you",
        needsHumanReason: task.does === "needs_you" ? "question" : null,
        waitingOn: task.does === "needs_you" ? "nat" : null,
        mergeDue: false,
        willStart: task.does === "will_start",
        waitUntil: null,
        runningSessions: task.does === "running" ? 1 : 0,
        gateRunning: 0,
        lastProgressAt: null,
        url: task.url ?? null,
        fetchedAt: new Date(now),
      })),
  );
  const none = () => table("none", []);
  const prisma = {
    bot: table("bot", bots),
    scratchpadItem: table("scratchpadItem", items),
    forkGoalLink: table("forkGoalLink", links),
    run: table("run", fixture.runs ?? []),
    routine: table("routine", []),
    message: { ...none(), findFirst: vi.fn(async () => null) },
    cloudAgent: none(),
    forkGoalNudge: none(),
    forkHubTaskStatus: table("forkHubTaskStatus", hubRows),
    forkHubObserverState: { findUnique: vi.fn(async () => null) },
    forkGoalUserSettings: { findUnique: vi.fn(async () => null) },
  };
  return { prisma: prisma as unknown as PrismaClient, wheres };
}

/** A run of bot `botId` in `spaceId`, as the tool handler sees it. */
export function runContext(prisma: PrismaClient, spaceId: string, botId: string): RunContext {
  return {
    deps: { prisma },
    run: { id: "run-1", spaceId, userId: "owner" },
    bot: { id: botId, userId: "owner" },
  } as unknown as RunContext;
}

export const toolCall = (args: Record<string, unknown>) =>
  ({
    name: "focus_list",
    args,
    finish: async (result: unknown) => result,
  }) as unknown as ToolCall;
