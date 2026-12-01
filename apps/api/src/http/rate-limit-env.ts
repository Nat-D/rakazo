/**
 * A request limit read from the environment: the default when the variable is unset, a positive
 * whole number as given, and 0 for no limit. Anything else is an error, so a typo never leaves a
 * limit off while the operator believes it is on.
 */
export function requestLimitFromEnv(
  name: string,
  fallback: number,
  source: NodeJS.ProcessEnv = process.env,
): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number (0 turns the limit off)`);
  return Number(raw);
}

/** A 429 that tells the caller when to try again. */
export function tooManyRequests(retryAfterSeconds: number, body = "Too Many Requests"): Response {
  return new Response(body, {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds) },
  });
}
