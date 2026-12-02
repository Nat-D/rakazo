import { z } from "zod";

/** What a value read through a secret source may become. */
export const SECRET_REF_USES = ["mcp_credential", "webhook_secret"] as const;
export const SecretRefUseSchema = z.enum(SECRET_REF_USES);
export type SecretRefUse = z.infer<typeof SecretRefUseSchema>;

/** A source's name, as the deployment's source list declares it. */
export const SecretSourceName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

const KEY_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * A file name under a source: one name or `dir/name`, from letters, digits, `.`, `_` and `-`.
 * No absolute path, no `.` or `..` segment, no NUL. The source host's chroot bounds the rest.
 */
export function isSecretRefKey(key: string): boolean {
  if (key.length > 255) return false;
  const segments = key.split("/");
  return (
    segments.length <= 2 &&
    segments.every((segment) => KEY_SEGMENT.test(segment) && segment !== "." && segment !== "..")
  );
}

export const SecretRefKey = z.string().refine(isSecretRefKey, "Not a valid key");

/** A value named by where it lives, never by the value itself. */
export const SecretRefSchema = z.strictObject({ source: SecretSourceName, key: SecretRefKey });
export type SecretRef = z.infer<typeof SecretRefSchema>;

/** An MCP header filled from a reference, sent as `prefix + value`. */
export const SecretHeaderRefSchema = SecretRefSchema.extend({
  prefix: z
    .string()
    .max(64)
    .regex(/^[\x20-\x7e]*$/)
    .optional(),
});
export type SecretHeaderRef = z.infer<typeof SecretHeaderRefSchema>;
