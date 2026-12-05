import type { MouseEvent, TouchEvent } from "react";

/*
 * Fork only: a press and hold that opened a chat's menu is not also a tap (T-3242, PR #29).
 *
 * Base UI's ContextMenu.Trigger opens its menu after a 500 ms touch, but does not stop the
 * browser from turning the finger's release into a click. On a roster row that click opens the
 * chat, which navigates away and (on a phone) closes the drawer and the menu with it. These
 * handlers, spread onto the trigger, cancel the release of a press during which the menu opened,
 * so no click follows; an ordinary short tap is left alone and still opens the chat.
 *
 * State is kept per element in WeakMaps, so one shared object serves every row without hooks.
 */

/** Base UI's trigger sets this while its menu is open. */
const OPEN_ATTRIBUTE = "data-popup-open";
/** How long after a cancelled release a stray click is still swallowed. */
const STRAY_CLICK_MS = 1_000;

/** Whether the menu was already open when the press began (then the press did not open it). */
const openAtPressStart = new WeakMap<Element, boolean>();
/** Until when (event time) a click on the element is the tail of a long press. */
const swallowClickUntil = new WeakMap<Element, number>();

function onTouchStart(event: TouchEvent<Element>) {
  const element = event.currentTarget;
  if (event.touches.length !== 1) {
    openAtPressStart.delete(element);
    return;
  }
  openAtPressStart.set(element, element.hasAttribute(OPEN_ATTRIBUTE));
  swallowClickUntil.delete(element);
}

function onTouchEnd(event: TouchEvent<Element>) {
  const element = event.currentTarget;
  const wasOpen = openAtPressStart.get(element);
  openAtPressStart.delete(element);
  if (wasOpen !== false || !element.hasAttribute(OPEN_ATTRIBUTE)) return;
  // The menu opened during this press: it was a long press, not a tap.
  if (event.cancelable) event.preventDefault();
  swallowClickUntil.set(element, event.timeStamp + STRAY_CLICK_MS);
}

function onTouchCancel(event: TouchEvent<Element>) {
  openAtPressStart.delete(event.currentTarget);
}

/** A browser that clicks anyway (the release was not cancelable) still doesn't open the chat. */
function onClickCapture(event: MouseEvent<Element>) {
  const element = event.currentTarget;
  const until = swallowClickUntil.get(element);
  if (until === undefined) return;
  swallowClickUntil.delete(element);
  if (event.timeStamp > until) return;
  event.preventDefault();
  event.stopPropagation();
}

/** Spread onto a `ContextMenuTrigger` whose click opens something. */
export const forkLongPressTapGuard = {
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
  onClickCapture,
} as const;
