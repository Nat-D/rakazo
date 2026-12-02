import { createHash, timingSafeEqual } from "node:crypto";

/** The longest value a reference may hold: the vault's own limit. */
export const SECRET_REF_MAX_BYTES = 16 * 1024;
export const SECRET_REF_MIN_BYTES = 32;
const SECRET_REF_MIN_DISTINCT_BYTES = 16;

export const SECRET_REF_VALUE_REFUSALS = [
  "too_large",
  "too_short",
  "bad_bytes",
  "low_variety",
] as const;
export type SecretRefValueRefusal = (typeof SECRET_REF_VALUE_REFUSALS)[number];

export type CheckedSecretRefValue =
  | { ok: true; value: string; length: number; fingerprint: string }
  | { ok: false; reason: SecretRefValueRefusal };

/**
 * Check a value read through a reference before anything is derived from it. One trailing newline
 * is dropped (files usually end with one). The value must be at least 32 printable ASCII bytes with
 * no whitespace and at least 16 distinct bytes. A refused value yields only its reason: no length
 * and no fingerprint.
 */
export function checkSecretRefValue(raw: Uint8Array): CheckedSecretRefValue {
  if (raw.byteLength > SECRET_REF_MAX_BYTES) return { ok: false, reason: "too_large" };
  let end = raw.byteLength;
  if (end > 0 && raw[end - 1] === 0x0a) {
    end -= 1;
    if (end > 0 && raw[end - 1] === 0x0d) end -= 1;
  }
  const bytes = raw.subarray(0, end);
  if (bytes.byteLength < SECRET_REF_MIN_BYTES) return { ok: false, reason: "too_short" };
  const distinct = new Set<number>();
  for (const byte of bytes) {
    if (byte < 0x21 || byte > 0x7e) return { ok: false, reason: "bad_bytes" };
    distinct.add(byte);
  }
  if (distinct.size < SECRET_REF_MIN_DISTINCT_BYTES) return { ok: false, reason: "low_variety" };
  const value = Buffer.from(bytes).toString("ascii");
  return { ok: true, value, length: bytes.byteLength, fingerprint: secretRefFingerprint(value) };
}

/** The first 8 hex characters of SHA-256 of the value, as `sha256sum` prints them. */
export function secretRefFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

/** Whether two values are equal, in time that does not depend on where they differ. */
export function secretValuesEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b) && left.length === right.length;
}
