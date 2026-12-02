import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkSecretRefValue,
  secretRefFingerprint,
  secretValuesEqual,
} from "./secret-ref-value.js";

const VARIED = "abcdefghijklmnopqrstuvwxyzABCDEF0123456789-_";
const bytes = (text: string) => new TextEncoder().encode(text);

describe("checkSecretRefValue", () => {
  it("refuses 31 bytes and accepts 32", () => {
    expect(checkSecretRefValue(bytes(VARIED.slice(0, 31)))).toEqual({
      ok: false,
      reason: "too_short",
    });
    expect(checkSecretRefValue(bytes(VARIED.slice(0, 32)))).toMatchObject({ ok: true, length: 32 });
  });

  it("drops one trailing newline, and only one", () => {
    const value = VARIED.slice(0, 32);
    expect(checkSecretRefValue(bytes(`${value}\n`))).toMatchObject({ ok: true, value });
    expect(checkSecretRefValue(bytes(`${value}\r\n`))).toMatchObject({ ok: true, value });
    expect(checkSecretRefValue(bytes(`${value}\n\n`))).toEqual({ ok: false, reason: "bad_bytes" });
  });

  it("refuses whitespace and bytes that are not printable", () => {
    for (const bad of [" ", "\t", "\u0000", "é"]) {
      expect(checkSecretRefValue(bytes(`${VARIED.slice(0, 32)}${bad}x`)).ok).toBe(false);
    }
  });

  it("refuses a long value with few distinct bytes", () => {
    expect(checkSecretRefValue(bytes("abcdefgh".repeat(8)))).toEqual({
      ok: false,
      reason: "low_variety",
    });
  });

  it("refuses more than 16 KiB", () => {
    expect(checkSecretRefValue(bytes(VARIED.repeat(400)))).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("gives a refused value no length or fingerprint", () => {
    expect(Object.keys(checkSecretRefValue(bytes("short")))).toEqual(["ok", "reason"]);
  });
});

describe("secretRefFingerprint", () => {
  it("is the first 8 hex characters of sha256sum of the file without its newline", () => {
    const value = VARIED.slice(0, 40);
    const expected = createHash("sha256").update(value).digest("hex").slice(0, 8);
    expect(secretRefFingerprint(value)).toBe(expected);
    expect(checkSecretRefValue(bytes(`${value}\n`))).toMatchObject({ fingerprint: expected });
  });
});

describe("secretValuesEqual", () => {
  it("compares whole values", () => {
    expect(secretValuesEqual("same-value", "same-value")).toBe(true);
    expect(secretValuesEqual("same-value", "same-valuf")).toBe(false);
    expect(secretValuesEqual("same", "same-value")).toBe(false);
  });
});
