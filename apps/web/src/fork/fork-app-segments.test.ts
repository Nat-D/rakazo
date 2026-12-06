import { afterEach, expect, it } from "vitest";
import { initialBootstrapTarget } from "../lib/bootstrap-target";
import { setFocusEnabled } from "./focus/focus-switch";

// Fork only: /app/focus is the Focus page, not a chat, while its route is registered.

afterEach(() => setFocusEnabled(true));

it("does not read the Focus page as a chat while the switch is unknown or on", () => {
  expect(initialBootstrapTarget("/app/focus", false)).toEqual({
    botId: undefined,
    groupId: undefined,
  });
  setFocusEnabled(true);
  expect(initialBootstrapTarget("/app/focus?bot=b1", false)).toEqual({
    botId: undefined,
    groupId: undefined,
  });
});

it("leaves /app/focus to upstream, as a bot id, with the switch off", () => {
  setFocusEnabled(false);
  expect(initialBootstrapTarget("/app/focus", false)).toEqual({
    botId: "focus",
    groupId: undefined,
  });
});
