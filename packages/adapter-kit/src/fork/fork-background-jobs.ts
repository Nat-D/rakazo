import { z } from "zod";

/**
 * Fork job types (docs/plans/focus-board.md, part 4), spread into the closed job payload map.
 * `fork.goal-nudge-check` checks one bot's stalled goals; it is keyed per bot and moved to the
 * bot's next nudge time.
 */
export interface ForkBackgroundJobPayloads {
  "fork.goal-nudge-check": { botId: string };
}

export const FORK_JOB_PAYLOAD_SCHEMAS = {
  "fork.goal-nudge-check": z.object({ botId: z.string().min(1) }),
} satisfies {
  [Name in keyof ForkBackgroundJobPayloads]: z.ZodType<ForkBackgroundJobPayloads[Name]>;
};
