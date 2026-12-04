// @vitest-environment jsdom

import type { Space } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRoster } from "./sidebar-roster";
import { sidebarGroupsForSpaces } from "./space-sidebar";

// Fork only: names under the avatars in every mini rail (docs/plans/phone-bots-rail.md, D4(b)).

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray) => parts.join(""),
  plural: () => "",
}));
vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

const LONG_NAME = "Quarterly research assistant for the northern region accounts";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: noop,
        removeEventListener: noop,
      }) as unknown as MediaQueryList,
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const noop = () => undefined;

function bot(id: string, name: string, unread = false) {
  return {
    id,
    name,
    unread,
    spaceId: "space-1",
    pinned: false,
    sectionId: null,
    preview: "",
    status: "idle",
    avatarSet: null,
    color: null,
    runErrorId: null,
  } as unknown as Space["bots"][number];
}

function renderRoster({ mini, phoneRail }: { mini: boolean; phoneRail?: boolean }) {
  const space = {
    id: "space-1",
    name: "Personal",
    bots: [bot("bot-research", "Research", true), bot("bot-long", LONG_NAME)],
    groups: [],
    botSections: [],
  } as unknown as Space;
  act(() =>
    root.render(
      <SidebarRoster
        sidebarGroups={sidebarGroupsForSpaces([space], "")}
        collapsedSidebarSections={new Set()}
        bootstrapMe={{ spaceId: "space-1" }}
        botSections={[]}
        spaces={[space]}
        rosterDropKey={null}
        setRosterDropKey={noop}
        rosterDropAction={() => null}
        applyRosterDrop={noop}
        openSpaceChat={noop}
        openSpaceSettings={noop}
        setRenameSectionTarget={noop}
        setDeleteSectionTarget={noop}
        toggleSidebarSection={noop}
        inGroup={false}
        active={undefined}
        activeGroup={undefined}
        botsSidebarDensity="comfortable"
        dismissedRunErrorIds={new Set()}
        displayedRunError={null}
        draggedBotId={null}
        setDraggedBotId={noop}
        chatMenu={{ menu: null, setMenu: noop, content: null, has: () => true }}
        reorderRosterBot={noop}
        activeSnapshot={null}
        mini={mini}
        phoneRail={phoneRail}
      />,
    ),
  );
}

function tile(id: string) {
  const node = host.querySelector<HTMLElement>(`[data-roster-bot-id="${id}"]`);
  if (!node) throw new Error(`no tile for ${id}`);
  return node;
}

describe("the 768 px and wider mini rail", () => {
  it("names every avatar with the phone rail's label", () => {
    renderRoster({ mini: true });

    for (const [id, name] of [
      ["bot-research", "Research"],
      ["bot-long", LONG_NAME],
    ] as const) {
      const labels = tile(id).querySelectorAll("[data-rail-label]");
      expect(labels).toHaveLength(1);
      const label = labels[0]!;
      expect(label.textContent).toBe(name);
      expect(label.getAttribute("aria-hidden")).toBe("true");
      expect(label.getAttribute("dir")).toBe("auto");
      // D5(a): one line with an ellipsis, clipped only sideways so Thai marks stay whole.
      const classes = label.className.split(" ");
      expect(classes).toEqual(
        expect.arrayContaining([
          "min-h-4",
          "w-full",
          "min-w-0",
          "whitespace-nowrap",
          "text-ellipsis",
          "overflow-x-clip",
        ]),
      );
      expect(classes).not.toContain("truncate");
    }
    expect(tile("bot-research").querySelector("[data-rail-label]")?.className).toContain(
      "font-semibold",
    );
  });

  it("uses the phone rail's tile, keeps the full accessible name and the unread dot", () => {
    renderRoster({ mini: true });
    const long = tile("bot-long");
    const research = tile("bot-research");

    expect(long.className.split(" ")).toEqual(
      expect.arrayContaining(["w-full", "min-w-0", "flex-col", "gap-0.5", "px-0.5", "py-1"]),
    );
    expect(long.className).not.toContain("size-12");
    expect(long.getAttribute("aria-label")).toBe(LONG_NAME);
    // The hover tooltip already shows the name, so no native title doubles it.
    expect(long.hasAttribute("title")).toBe(false);
    expect(long.getAttribute("draggable")).toBe("true");
    expect(research.getAttribute("aria-describedby")).toBe("roster-unread-bot-bot-research");
    // The unread dot stays on the avatar's wrapper, before the label and outside it.
    const dot = research.querySelector("[data-roster-unread-dot]");
    const label = research.querySelector("[data-rail-label]");
    expect(dot).not.toBeNull();
    expect(label?.contains(dot ?? null)).toBe(false);
    expect(dot?.parentElement?.nextElementSibling).toBe(label);
  });
});

it("keeps the phone rail's title on its tiles", () => {
  renderRoster({ mini: true, phoneRail: true });
  expect(tile("bot-long").getAttribute("title")).toBe(LONG_NAME);
  expect(tile("bot-long").querySelectorAll("[data-rail-label]")).toHaveLength(1);
});

it("shows no rail labels in the full roster", () => {
  renderRoster({ mini: false });
  expect(host.querySelectorAll("[data-rail-label]")).toHaveLength(0);
  expect(tile("bot-long").hasAttribute("title")).toBe(false);
});
