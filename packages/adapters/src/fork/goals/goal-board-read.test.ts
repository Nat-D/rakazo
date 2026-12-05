import { describe, expect, it } from "vitest";
import type { BoardItem } from "./focus-list.test-support.js";
import { fakeBoardDb, HUB_ENV, runContext, toolCall } from "./focus-list.test-support.js";
import { focusListHandler } from "./focus-list-tool.js";
import { readSpaceGoalBoard } from "./goal-board-read.js";

const fixture = {
  bots: [
    { id: "lead", spaceId: "s1", name: "Lead" },
    { id: "dev", spaceId: "s1", name: "Dev" },
  ],
  items: [
    { id: "a", spaceId: "s1", botId: "dev", title: "A", hub: [{ id: "T-1", does: "running" }] },
    { id: "b", spaceId: "s1", botId: "lead", title: "B", ageMinutes: 300 },
    { id: "c", spaceId: "s1", botId: "dev", title: "C", hub: [{ id: "T-2", does: "needs_you" }] },
    { id: "d", spaceId: "s1", botId: "lead", title: "D", hub: [{ id: "T-3", does: "will_start" }] },
  ] satisfies BoardItem[],
};

const rowsOf = (goals: { itemId: string; status: string; reason: unknown; hubTasks: unknown }[]) =>
  goals.map(({ itemId, status, reason, hubTasks }) => ({ itemId, status, reason, hubTasks }));

describe("the board and focus_list read the same rows", () => {
  for (const [label, env] of [
    ["with the hub observer configured", HUB_ENV],
    ["without the hub observer", { FORK_FOCUS_BOARD: "on" }],
  ] as const)
    it(label, async () => {
      const board = await readSpaceGoalBoard(
        { prisma: fakeBoardDb(fixture).prisma },
        { spaceId: "s1", userId: "owner" },
        env,
      );
      const tool = (await focusListHandler(env)(
        runContext(fakeBoardDb(fixture).prisma, "s1", "lead"),
        toolCall({}),
      )) as { goals: Parameters<typeof rowsOf>[0] };
      expect(tool.goals).toHaveLength(4);
      expect(rowsOf(tool.goals)).toEqual(rowsOf(board.goals));
    });
});
