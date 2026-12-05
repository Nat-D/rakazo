import { HubObserverTaskSchema } from "@rakazo/contracts/fork";
import { describe, expect, it } from "vitest";
import { hubTaskStatusRow } from "./hub-status-repository.js";

const ORIGIN = "https://hub.example.test:8443";
const urlOf = (url: string) =>
  hubTaskStatusRow(HubObserverTaskSchema.parse({ id: "T-1", state: "running", url }), ORIGIN).url;

describe("hub task links", () => {
  it("keeps a link on the configured hub origin, and reads a path against it", () => {
    expect(urlOf(`${ORIGIN}/tasks/T-1`)).toBe(`${ORIGIN}/tasks/T-1`);
    expect(urlOf("/tasks/T-1")).toBe(`${ORIGIN}/tasks/T-1`);
  });

  it("drops a link to any other origin", () => {
    expect(urlOf("https://elsewhere.example.test/tasks/T-1")).toBeNull();
    expect(urlOf("https://hub.example.test/tasks/T-1")).toBeNull();
    expect(urlOf("//elsewhere.example.test/x")).toBeNull();
    expect(urlOf("javascript:alert(1)")).toBeNull();
  });
});
