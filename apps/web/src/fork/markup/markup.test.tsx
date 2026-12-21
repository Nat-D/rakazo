// @vitest-environment jsdom
import type { Me, ThreadMessage } from "@rakazo/contracts";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { useComposerActions } from "../../pages/shell/composer/use-composer-actions";
import { dimensions, flatten, identity, imagePoint, pinch } from "./drawing";
import { attachMarkup } from "./reply";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: String.raw, i18n: { locale: "en" } }),
}));

it("keeps image coordinates across scale and pan around an off-center pinch", () => {
  const view = pinch(
    identity,
    [
      { x: 50, y: 100 },
      { x: 150, y: 100 },
    ],
    [
      { x: 30, y: 120 },
      { x: 230, y: 120 },
    ],
    { x: 200, y: 150 },
  );
  expect(view).toEqual({ x: 130, y: 70, zoom: 2 });
  const size = dimensions(800, 400);
  expect(
    imagePoint(
      { x: 130, y: 120 },
      { left: 200 + view.x - 400, top: 150 + view.y - 200, width: 800, height: 400 },
      size,
    ),
  ).toEqual({ x: 200, y: 100 });
  expect(imagePoint({ x: 50, y: 50 }, { left: 0, top: 25, width: 200, height: 100 }, size)).toEqual(
    { x: 200, y: 100 },
  );
});
it("bounds long edges and canvas area without enlarging small sources", () => {
  expect(dimensions(600, 400)).toEqual({ width: 600, height: 400 });
  expect(dimensions(8192, 4096)).toEqual({ width: 4096, height: 2048 });
  expect(dimensions(4000, 4000)).toEqual({ width: 3464, height: 3464 });
});
it("exports the composited pixels to a distinct PNG and rejects encoding failure", async () => {
  const canvas = document.createElement("canvas");
  canvas.toBlob = (done, type) => done(new Blob(["pixels"], { type }));
  const result = await flatten(canvas, "photo.jpg");
  expect([result.name, result.type, result.size]).toEqual(["photo-markup.png", "image/png", 6]);
  canvas.toBlob = (done) => done(null);
  await expect(flatten(canvas, "photo.jpg")).rejects.toThrow();
});

let composer: ReturnType<typeof useComposerActions>;
let root: ReturnType<typeof createQueryRoot>;
const chat = "example";
function Harness() {
  composer = useComposerActions({
    activeId: chat,
    activeBotId: { current: chat },
    activeGroupId: { current: undefined },
    inGroup: false,
    activeSnapshot: null,
  } as Parameters<typeof useComposerActions>[0]);
  return null;
}
const messages = ["user", "bot"].map(
  (role) => ({ id: role, role, blocks: [] }) as unknown as ThreadMessage,
);
const file = new File(["pixels"], "image-markup.png", { type: "image/png" });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: () => "blob:test",
      revokeObjectURL: vi.fn(),
    }),
  );
  root = createQueryRoot(document.createElement("div"));
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  localStorage.clear();
});
it.each(messages)(
  "adds a reply to the $role image without sending or replacing draft content",
  (message) => {
    writeComposerDraft(chat, "keep this");
    const existing = new File(["notes"], "notes.txt", { type: "text/plain" });
    act(() => {
      composer.onAttachmentPick([existing]);
    });
    act(() => {
      expect(
        attachMarkup(
          { composer, currentChat: () => chat, messages },
          chat,
          message.id,
          file,
          () => false,
        ),
      ).toBe("ok");
    });
    expect(readComposerDraft(chat)).toBe("keep this");
    expect(composer.activePendingAttachments.map((item) => item.file)).toEqual([existing, file]);
    expect(composer.replyTarget).toBe(message);
    expect(composer.sentCount).toBe(0);
  },
);
it("leaves a conflicting quoted reply intact on cancellation or chat change", () => {
  act(() => {
    composer.setReplyTarget(messages[0]!);
    composer.setReplyQuote("keep");
  });
  const draft = { composer, currentChat: () => chat, messages };
  expect(attachMarkup(draft, chat, "bot", file, () => false)).toBe("cancel");
  expect(attachMarkup(draft, "other", "bot", file, () => true)).toBe("unavailable");
  expect(composer.replyQuote).toBe("keep");
  expect(composer.activePendingAttachments).toHaveLength(0);
  act(() => {
    expect(attachMarkup(draft, chat, "bot", file, () => true)).toBe("ok");
  });
  expect(composer.replyTarget).toBe(messages[1]);
  expect(composer.replyQuote).toBeNull();
});
it("checks the configured limits before changing the draft", () => {
  const draft = {
    composer,
    currentChat: () => chat,
    messages,
    me: { maxUploadSizeBytes: 1 } as Me,
  };
  expect(attachMarkup(draft, chat, "bot", file, () => true)).toBe("size");
  expect(composer.replyTarget).toBeNull();
  expect(composer.activePendingAttachments).toHaveLength(0);
});
it("keeps the quote on the same reply and rejects a full composer", () => {
  act(() => {
    composer.setReplyTarget(messages[1]!);
    composer.setReplyQuote("same");
  });
  const current = () => ({
    composer,
    currentChat: () => chat,
    messages,
    me: { maxAttachmentsPerMessage: 1 } as Me,
  });
  act(() => {
    expect(attachMarkup(current(), chat, "bot", file, () => false)).toBe("ok");
  });
  expect(composer.replyQuote).toBe("same");
  expect(attachMarkup(current(), chat, "user", file, () => true)).toBe("count");
  expect(composer.replyTarget).toBe(messages[1]);
  expect(composer.activePendingAttachments).toHaveLength(1);
});
