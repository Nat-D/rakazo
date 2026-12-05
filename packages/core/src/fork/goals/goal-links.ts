/** Structured links from a scratchpad item (a goal) to the work done for it elsewhere. */

export const MAX_HUB_TASK_IDS = 20;
export const MAX_OFFICE_TASK_ID_LENGTH = 100;
export const MAX_OFFICE_TASK_URL_LENGTH = 2_000;
/** A bot's short reason it waits on Nat's decision (D21). */
export const MAX_WAITING_ON_NAT_LENGTH = 120;

const HUB_TASK_ID = /^T-\d{1,7}$/;
/** Ids written in free text before the structured field existed; short ones are too ambiguous. */
const HUB_TASK_ID_IN_TEXT = /\bT-\d{3,7}\b/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export type GoalLinks = {
  hubTaskIds: string[];
  officeTaskId: string | null;
  officeTaskUrl: string | null;
  /** The bot waits on Nat's decision for this reason (D21); null when it does not. */
  waitingOnNat: string | null;
  /** When the reason was set or last changed; null with it. */
  waitingOnNatSince: Date | null;
};

/** A tool call's link fields, validated. Absent fields leave the stored value alone. */
export type GoalLinkChange = {
  /** Added to the item's ids, never replacing them. */
  hubTaskIds?: string[];
  removeHubTaskIds?: string[];
  /** null clears the stored value. */
  officeTaskId?: string | null;
  officeTaskUrl?: string | null;
  waitingOnNat?: string | null;
};

export const GOAL_LINK_ARG_NAMES = [
  "hubTaskIds",
  "removeHubTaskIds",
  "officeTaskId",
  "officeTaskUrl",
  "waitingOnNat",
] as const;

type Result<T> = { value: T } | { error: string };

export function normalizeHubTaskIds(value: unknown, field = "hubTaskIds"): Result<string[]> {
  const invalid = { error: `${field} must be a list of hub task ids like T-1234.` };
  if (!Array.isArray(value)) return invalid;
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return invalid;
    const id = entry.trim().toUpperCase();
    if (!HUB_TASK_ID.test(id)) return invalid;
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_HUB_TASK_IDS)
    return { error: `${field} can hold at most ${MAX_HUB_TASK_IDS} ids.` };
  return { value: ids };
}

/** An empty string means "clear" (null). */
export function normalizeOfficeTaskId(value: unknown): Result<string | null> {
  if (typeof value !== "string") return { error: "officeTaskId must be a string." };
  const id = value.trim();
  if (!id) return { value: null };
  if (id.length > MAX_OFFICE_TASK_ID_LENGTH || CONTROL_CHARACTERS.test(id))
    return {
      error: `officeTaskId must be at most ${MAX_OFFICE_TASK_ID_LENGTH} printable characters.`,
    };
  return { value: id };
}

/** An empty string means "clear" (null). Only https links are kept. */
export function normalizeOfficeTaskUrl(value: unknown): Result<string | null> {
  const invalid = {
    error: `officeTaskUrl must be an https link of at most ${MAX_OFFICE_TASK_URL_LENGTH} characters.`,
  };
  if (typeof value !== "string") return invalid;
  const text = value.trim();
  if (!text) return { value: null };
  if (text.length > MAX_OFFICE_TASK_URL_LENGTH || CONTROL_CHARACTERS.test(text)) return invalid;
  const url = URL.parse(text);
  if (url?.protocol !== "https:" || !url.hostname) return invalid;
  return { value: text };
}

/** An empty string means "clear" (null). */
export function normalizeWaitingOnNat(value: unknown): Result<string | null> {
  const invalid = {
    error: `waitingOnNat must be at most ${MAX_WAITING_ON_NAT_LENGTH} printable characters.`,
  };
  if (typeof value !== "string") return invalid;
  const reason = value.trim();
  if (!reason) return { value: null };
  if (reason.length > MAX_WAITING_ON_NAT_LENGTH || CONTROL_CHARACTERS.test(reason)) return invalid;
  return { value: reason };
}

/**
 * Splits a scratchpad tool call's link fields from the rest of its arguments and validates them.
 * `add` takes no removals: there is nothing to remove from a new item.
 */
export function parseGoalLinkArgs(
  args: Record<string, unknown>,
  mode: "add" | "update",
): { change: GoalLinkChange; rest: Record<string, unknown> } | { error: string } {
  const { hubTaskIds, removeHubTaskIds, officeTaskId, officeTaskUrl, waitingOnNat, ...rest } = args;
  const change: GoalLinkChange = {};
  if (hubTaskIds !== undefined) {
    const ids = normalizeHubTaskIds(hubTaskIds);
    if ("error" in ids) return ids;
    change.hubTaskIds = ids.value;
  }
  if (removeHubTaskIds !== undefined) {
    if (mode === "add") return { error: "removeHubTaskIds only applies to scratchpad_update." };
    const ids = normalizeHubTaskIds(removeHubTaskIds, "removeHubTaskIds");
    if ("error" in ids) return ids;
    change.removeHubTaskIds = ids.value;
  }
  if (officeTaskId !== undefined) {
    const id = normalizeOfficeTaskId(officeTaskId);
    if ("error" in id) return id;
    change.officeTaskId = id.value;
  }
  if (officeTaskUrl !== undefined) {
    const url = normalizeOfficeTaskUrl(officeTaskUrl);
    if ("error" in url) return url;
    change.officeTaskUrl = url.value;
  }
  if (waitingOnNat !== undefined) {
    const reason = normalizeWaitingOnNat(waitingOnNat);
    if ("error" in reason) return reason;
    change.waitingOnNat = reason.value;
  }
  return { change, rest };
}

export function goalLinkChangeIsEmpty(change: GoalLinkChange): boolean {
  return Object.keys(change).length === 0;
}

/**
 * The links after a change: hub ids are added, then removals applied; office fields and the
 * waiting reason replace. The reason's time restarts only when its text changes.
 */
export function applyGoalLinkChange(
  current: GoalLinks | null,
  change: GoalLinkChange,
  now: Date = new Date(),
): Result<GoalLinks> {
  const removed = new Set(change.removeHubTaskIds);
  const hubTaskIds = [
    ...new Set([...(current?.hubTaskIds ?? []), ...(change.hubTaskIds ?? [])]),
  ].filter((id) => !removed.has(id));
  if (hubTaskIds.length > MAX_HUB_TASK_IDS)
    return {
      error: `An item links at most ${MAX_HUB_TASK_IDS} hub tasks. Remove some with removeHubTaskIds first.`,
    };
  return {
    value: {
      hubTaskIds,
      officeTaskId:
        change.officeTaskId !== undefined ? change.officeTaskId : (current?.officeTaskId ?? null),
      officeTaskUrl:
        change.officeTaskUrl !== undefined
          ? change.officeTaskUrl
          : (current?.officeTaskUrl ?? null),
      ...nextWaitingOnNat(current, change.waitingOnNat, now),
    },
  };
}

function nextWaitingOnNat(
  current: GoalLinks | null,
  reason: string | null | undefined,
  now: Date,
): Pick<GoalLinks, "waitingOnNat" | "waitingOnNatSince"> {
  const kept = {
    waitingOnNat: current?.waitingOnNat ?? null,
    waitingOnNatSince: current?.waitingOnNat ? (current.waitingOnNatSince ?? now) : null,
  };
  if (reason === undefined || reason === kept.waitingOnNat) return kept;
  return { waitingOnNat: reason, waitingOnNatSince: reason === null ? null : now };
}

/**
 * The hub tasks a goal points at. Structured ids win and the text is then not read at all;
 * otherwise ids written in the title or notes, marked `fromNotes` because they are only a guess
 * (a quoted example looks the same) and must never decide whether a goal is nudged.
 */
export function hubTaskIdsOf(
  item: { title: string; notes: string },
  links: Pick<GoalLinks, "hubTaskIds"> | null | undefined,
): { ids: string[]; fromNotes: boolean } {
  if (links?.hubTaskIds.length) return { ids: links.hubTaskIds, fromNotes: false };
  const found = new Set<string>();
  for (const text of [item.title, item.notes])
    for (const match of text.matchAll(HUB_TASK_ID_IN_TEXT)) {
      if (found.size >= MAX_HUB_TASK_IDS) break;
      found.add(match[0]);
    }
  return { ids: [...found], fromNotes: found.size > 0 };
}
