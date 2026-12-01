import { describe, expect, it } from "vitest";
import { storedLimitList } from "./bot-limits.js";

describe("storedLimitList", () => {
  it("is null when the limit is not set", () => {
    expect(storedLimitList(null)).toBeNull();
    expect(storedLimitList(undefined)).toBeNull();
  });

  it("returns the trimmed names, and keeps an empty list as a limit that allows nothing", () => {
    expect(storedLimitList([" message_bot ", ""])).toEqual(["message_bot"]);
    expect(storedLimitList([])).toEqual([]);
  });

  it("treats a damaged value as a limit that allows nothing", () => {
    expect(storedLimitList("message_bot")).toEqual([]);
    expect(storedLimitList({})).toEqual([]);
    expect(storedLimitList(["a", 1])).toEqual([]);
  });
});
