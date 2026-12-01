/**
 * A per-bot limit stored as a JSON list of strings: `null` when the limit is not set, the list when
 * it is. A stored value that is not a list of strings still counts as set, with nothing allowed, so a
 * damaged row never lifts a limit meant to restrict a bot.
 */
export function storedLimitList(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return [];
  return value.every((item) => typeof item === "string")
    ? value.map((item: string) => item.trim()).filter(Boolean)
    : [];
}
