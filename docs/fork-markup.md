# Markup & Reply

The web lightbox and Electron use the same editor. Enable it with `VITE_FORK_MARKUP=1` when starting Vite or building the web client. The default is off. Native Expo viewing is unchanged.

Open a chat image and select **Markup**. Drag with one finger, a pen or a mouse. Select **Text**, tap the image, type and choose **Add**. Use two fingers to zoom and pan. Reset zoom returns to the full picture. Clear can be undone. The editor remembers up to 100 changes.

**Reply with markup** queues a new PNG in the current chat. The composer uploads it only on Send. The original stays unchanged. The PNG contains the whole image even when zoomed in. It keeps the original dimensions up to 4,096 pixels per edge and 12 million pixels total. The configured upload byte and count limits still apply. A failed export leaves the editor open. A different reply needs confirmation, and a quote on the same message stays in place.

If the chat changes, reopen the same picture and choose Markup to resume completed marks while the same chat shell remains mounted. A reload clears these in-memory edits. Unsubmitted text and undo history do not follow a chat switch.

## Visual verification

Use the local test stack with synthetic messages. Set the switch for both the web client and Playwright. In the test lane run the following from the repository root.

```sh
VITE_FORK_MARKUP=1 pnpm --filter @rakazo/web e2e chat/fork-markup.spec.ts chat/image-gallery.spec.ts
```

The fork spec draws two PNGs locally, opens the second through the gallery and captures the marked image. Repeat the following checks with a single bot image and a user message containing several images.

1. Type a draft and attach a small file. Open a picture, navigate to another slide and choose Markup. Check that arrows and slide thumbnails stay out of the editor.
2. Try a 1280 × 780 desktop, 320 × 780 touch phone and 768 × 780 unfolded viewport. Draw over a distinct edge, then resize between widths. The mark should stay on that edge. Try the five colors, an arrow, a rectangle and a text label.
3. Start with a clean image and pinch, move both fingers, then lift one before the other. Undo should still be disabled. Draw a line, clear, undo and redo. Decline the discard prompt and check the marks remain.
4. Choose Reply with markup. Verify the original message in the reply chip, the existing draft and file, and one new PNG. There should be no new message. Reopen the original to check its pixels are unchanged.
5. Arm another reply and decline replacement. Fill the attachment limit and retry. Switch chats during export and check that no file or reply appears in the destination. With the switch off, repeat ordinary viewing, keyboard navigation and dismissal.

## Local Chromium examples

These captures use the real lightbox and editor with generated 960 × 540 pictures and local attachment callbacks. Touch and pen input were emulated.

[Desktop with mouse and pen](media/fork-markup/markup-1280.png) · [Narrow phone](media/fork-markup/markup-320.png) · [Unfolded with pinch zoom](media/fork-markup/markup-768.png)
