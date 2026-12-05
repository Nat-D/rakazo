import * as z from "zod";
import { HubTaskStateSchema } from "./goals-rpc.js";

/**
 * The Claude Session Hub's observer API, as Rakazo reads it (docs/plans/focus-board.md, "3. Hub
 * status ingest"). Parsing is lenient field by field: a value the hub adds later, or one this
 * version does not know, becomes `null` or `unknown` instead of failing the whole batch.
 * Only ids, states and flags are read. The hub sends no task text, and Rakazo keeps none.
 */

/** A hub task id, `T-` and digits. */
export const HUB_TASK_ID_PATTERN = /^T-\d+$/;
/** The most ids one batch read takes. */
export const HUB_OBSERVER_MAX_IDS = 100;
/** The most tasks one feed page returns. */
export const HUB_OBSERVER_MAX_FEED_LIMIT = 200;

/** The change counter is stored as BIGINT and read as a number, so it must stay exact. */
const MAX_CHANGE_SEQ = Number.MAX_SAFE_INTEGER;
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().catch(null);
const bool = z.boolean().catch(false);
const nullableBool = nullable(z.boolean());
const code = z.string().max(80);
const isoOrNull = nullable(z.string().datetime({ offset: true }));
const list = <T extends z.ZodType>(schema: T, max: number) =>
  z
    .array(z.unknown())
    .optional()
    .catch([])
    .transform((items) =>
      (items ?? []).slice(0, max).flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data as z.output<T>] : [];
      }),
    );

export const HubSessionSchema = z.object({
  id: code,
  mode: nullable(code),
  state: z.enum(["running", "waiting", "ended"]).catch("ended"),
  startedAt: isoOrNull,
  endedAt: isoOrNull,
});

const GatePartSchema = z.boolean().nullable().catch(null);

export const HubGatePrSchema = z.object({
  repo: code,
  number: z.number().int().nonnegative(),
  ok: GatePartSchema,
  green: GatePartSchema,
  reviews: GatePartSchema,
  test: GatePartSchema,
  waived: GatePartSchema,
  tier: nullable(z.union([code, z.number()])),
  /** The hub's reason codes only, never free text. */
  why: list(code, 10),
});

export const HubGateTaskSchema = z.object({
  id: z.string().regex(HUB_TASK_ID_PATTERN),
  kind: nullable(code),
  state: HubTaskStateSchema.catch("unknown"),
});

export const HubGateSchema = z.object({
  ok: nullableBool,
  prs: list(HubGatePrSchema, 20),
  tasks: list(HubGateTaskSchema, 20),
});

/** One task of an H2 batch read or an H3 feed page. */
export const HubObserverTaskSchema = z.object({
  id: z.string().regex(HUB_TASK_ID_PATTERN),
  state: HubTaskStateSchema.catch("unknown"),
  kind: nullable(z.enum(["work", "review", "test"])),
  needsHuman: bool,
  needsHumanReason: nullable(z.enum(["question", "approval", "blocked", "stalled"])),
  waitingOn: nullable(z.enum(["nat", "agent"])),
  mergeDue: bool,
  willStart: bool,
  waitReason: nullable(z.enum(["dispatch", "deps", "slot", "gpu", "rate_limit"])),
  /** Set only when the hub really knows a time; Rakazo never estimates one. */
  waitUntil: isoOrNull,
  sessions: list(HubSessionSchema, 50),
  gate: nullable(HubGateSchema),
  lastProgressAt: isoOrNull,
  updatedAt: isoOrNull,
  /** The observer's change counter (not `seq`). Absent on an unknown id from a batch read. */
  changeSeq: nullable(z.number().int().nonnegative().max(MAX_CHANGE_SEQ)),
  url: nullable(z.string().max(2_048)),
});
export type HubObserverTask = z.output<typeof HubObserverTaskSchema>;

/** H2: `GET /api/observer/tasks?ids=…`, answered in request order. */
export const HubObserverBatchSchema = z.object({ tasks: list(HubObserverTaskSchema, 100) });

/** H3: `GET /api/observer/tasks?changed_since=…&limit=…`. The cursor is opaque. */
export const HubObserverFeedSchema = z.object({
  tasks: list(HubObserverTaskSchema, HUB_OBSERVER_MAX_FEED_LIMIT),
  cursor: z.string().min(1).max(1_024),
  more: z.boolean().catch(false),
});

/** H4: the body of a push. It only signals; Rakazo reads the task again. */
export const HubTaskChangedEventSchema = z.object({
  type: z.literal("task.changed"),
  id: z.string().regex(HUB_TASK_ID_PATTERN),
  changeSeq: z.number().int().nonnegative().max(MAX_CHANGE_SEQ),
  updatedAt: z.string().max(64).optional(),
});
export type HubTaskChangedEvent = z.output<typeof HubTaskChangedEventSchema>;

/** What a cached gate keeps per PR: flags, tier and the hub's reason codes. No text. */
export type HubGateSummary = {
  ok: boolean | null;
  prs: {
    repo: string;
    number: number;
    ok: boolean | null;
    green: boolean | null;
    reviews: boolean | null;
    test: boolean | null;
    waived: boolean | null;
    tier: string | number | null;
    why: string[];
  }[];
  tasks: { id: string; kind: string | null; state: z.output<typeof HubTaskStateSchema> }[];
};
