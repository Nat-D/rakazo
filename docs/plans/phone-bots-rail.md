# Plan: a bots rail on phone widths (fork only)

Status: revision 1, proposed, for review as a plan. This document changes no code. Nat asked for this
on 4 Dec 2026. The change is for the fork `Nat-D/rakazo` only. Nothing is offered upstream.

## Problem

On his phone (Android Chrome, Galaxy Fold, both screens), Nat sees no bots at all until he opens the
hamburger drawer. He wants the left bots sidebar to collapse to a narrow rail of bot avatars, with
their unread and needs-you marks, the way it already can on a laptop.

### What the code does today (checked on this branch)

- **768 CSS px and wider.** `ShellSidebar` (`apps/web/src/pages/shell/sidebar/shell-sidebar.tsx`)
  renders the ui-web `Sidebar` with `collapsible="icon"`. When the stored preference
  `rakazo:bots-sidebar-collapsed:<userId>` is `"1"` (`apps/web/src/lib/preferences/bots-sidebar-pref.ts`,
  read in `use-sidebar-view.ts`), `mini` is true and the sidebar is `BOTS_SIDEBAR_MINI_WIDTH` (72 px)
  wide (`use-sidebar-resize.ts`, `sidebar-layout.tsx`). In `mini`:
  - `SidebarHeader` shows the restore toggle (`PanelLeft`, "Show bots",
    `data-testid="restore-bots-sidebar"`) and Create (`+`). Search and Activity are hidden.
  - `SidebarRoster` shows each bot or group as a 48 px tile with a 40 px avatar. It has an unread dot
    (`data-roster-unread-dot`), an error dot, and the avatar's own working or waiting animation
    (`logoAvatarStatusActivity`: `waiting_input` and `waiting_takeover` give `waiting`). The tile's
    accessible name is the chat name, and its description says unread and the status ("Needs you").
  - `SidebarFooter` shows the account avatar, which opens the account menu.
  - Archived, snoozed, the passkey offer and the search box are hidden.
  - `apps/web/e2e/shell/sidebar-mini-resize.spec.ts` covers this at 1400×900.
- **Below 768 CSS px.** `useIsMobile()` (`packages/ui-web/src/hooks/use-mobile.ts`,
  `MOBILE_BREAKPOINT = 768`) is true. Shell passes `isMobile` to `useSidebarView`, which forces
  `mini = collapsed && !isMobile`, so it is always false. `ShellSidebar` renders
  `collapsible="none"` as an absolutely positioned drawer, `w-[calc(100%-48px)] max-w-[316px]`,
  translated off screen, `inert` and `aria-hidden` while closed. `useMobileSidebar` opens it from
  the hamburger in `ChatHeader` (`data-navigation-trigger`, "Open navigation", `md:hidden`) or with
  a swipe that starts within 32 px of the leading edge. It closes it on Escape, a tap on the scrim
  ("Close navigation"), opening a chat (`selectBot`, `openSpaceChat`), or growing past 768 px. The
  minimize toggle in the header is `hidden md:inline-flex`, so a phone has no way to set the
  collapsed preference. `apps/web/e2e/shell/mobile-sidebar-swipe.spec.ts` covers the drawer at
  390×844.
- **The ui-web `Sidebar`'s icon mode cannot be used on a phone as it is.** Its desktop container is
  `hidden md:block` / `md:flex`, and with `isMobile` it turns into a `Sheet`. The rail on a phone
  therefore has to stay on the `collapsible="none"` path that Shell already uses there. It must not
  change `packages/ui-web`.
- **Both Fold screens are below 768 in portrait.** Approximate Chrome widths (screen pixels ÷ about
  2.6): cover screens about 344 (Fold 5), about 370 (Fold 6) and about 412 (Fold 7). Inner screens
  about 690 to 750 wide. The unfolded screen in landscape is about 830 wide or more, and there it
  already gets the desktop layout and the desktop mini rail. Step 0 measures the real numbers.
- **The Expo app (`apps/mobile`) does not share this code.** No file there imports `apps/web` or
  `ShellSidebar`. It is unaffected.
- **Electron hosts the web UI.** A desktop window narrower than 768 px uses the phone layout too.

## Approach

**On phone widths, the existing collapsed preference means "rail" instead of nothing.** The same
mini components render in a 72 px column at the leading edge, in normal flow, so the chat column
starts after it. Opening the drawer widens that same column to the drawer's width over the chat,
with `mini` off. That shows the full roster, search, Activity, archived and snoozed chats. Closing
the drawer shrinks it back to the rail.

1. **How it is switched on: the existing toggle and preference, per device (D1).**
   - The toggle in `SidebarHeader` becomes visible on phone widths at or above the rail minimum
     (D2). Below that minimum it stays hidden, as now.
   - In the open drawer, with rail mode off, the toggle shows "Minimize bots" (`PanelLeftClose`).
     Tapping it sets the collapsed preference and closes the drawer, leaving the rail. This is the
     desktop meaning: minimize the sidebar to icons.
   - In the rail, the toggle shows "Show bots" (`PanelLeft`). Tapping it clears the preference and
     opens the drawer. On a phone the full sidebar is the drawer. When that drawer closes, nothing
     stays on screen, as today. This is how rail mode is turned off.
   - In the drawer opened from the rail (hamburger or swipe), the toggle shows "Minimize bots".
     Tapping it closes the drawer and the rail stays.
   - The preference is the existing `rakazo:bots-sidebar-collapsed:<userId>` in localStorage, so it
     is per browser. The phone's value does not change the laptop's. On the Fold it is the same
     value in portrait (rail) and landscape (desktop mini), which is consistent.
   - The default stays "off" (not collapsed), so a phone that never taps the toggle looks the way it
     does today. Nat taps it once on each screen's browser. Because it is the same browser, once is
     enough.
   - No new copy, no new preference key, no settings row.
2. **Tapping a bot icon opens that chat.** The roster tile already calls `openSpaceChat`, which
   closes the drawer (a no-op in the rail) and navigates. Long-press opens the existing chat context
   menu, as the drawer rows do today.
3. **Reaching everything else.**
   - Create (`+`) and the account menu are in the rail itself, already in the mini header and
     footer.
   - The full list, search, Activity, archived and snoozed chats are in the drawer. It opens from
     the hamburger in the chat header (kept unchanged), from "Show bots" (which also turns rail mode
     off), or from the edge swipe. The `search` keyboard shortcut keeps opening the drawer.
   - The hamburger stays because existing specs and focus restoration depend on it, and it is the
     only control that opens the drawer while keeping rail mode on.
4. **Width gate (D2).** The rail shows only when the phone-width viewport is at least
   `PHONE_RAIL_MIN_WIDTH`. A narrower window falls back to drawer-only even with the preference set.
   This is one `matchMedia` query.
5. **Electron is excluded** (`desktopBridge()` set): a narrow desktop window keeps the drawer. The
   mini header with window controls has only been laid out for the desktop rail. This keeps the
   change to the browser and PWA, which is what Nat uses on the phone.

### Space cost

The rail is 72 px, reused as is. The chat column is the viewport minus 72:

| Screen (approx. CSS px)   | Chat today | Chat with rail | Share of the width |
| ------------------------- | ---------- | -------------- | ------------------ |
| Fold 5 cover, 344×882     | 344        | 272            | 21 %               |
| 360-class phone           | 360        | 288            | 20 %               |
| 390×844                   | 390        | 318            | 18 %               |
| 412×915 (Fold 7 cover)    | 412        | 340            | 17 %               |
| Fold inner, about 690×829 | 690        | 618            | 10 %               |

What changes in the chat column:

- **Composer.** Its textarea already re-measures on width change (`use-composer-layout.ts`). At
  272 px the risk is the action row: attach, model picker chip, dictation and send. The e2e asserts
  that send and the textarea lie fully inside the viewport and that nothing scrolls sideways. If
  that fails at 344, D2 raises the minimum rather than changing the composer.
- **Message bubbles and cards.** These are already `max-w-full` with `wrap-anywhere`, and touch
  devices (`hover:none`) use full width, so they wrap more. The gallery fixture
  `/e2e/fixtures/gallery.html?embed&scenario=secrets`, rendered at 272 px wide, is the same check
  `transcript-no-sideways-scroll.spec.ts` makes at 390.
- **Chat header.** The hamburger, chip and actions use a `1fr auto 1fr` grid. The chip truncates. It
  is checked in the screenshots.
- **Right panels (bot settings, pages, create group).** They are `absolute end-0 w-full
  max-w-[384px]` over the shell and cover the chat on a phone. With the rail they also cover all of
  it except a 6 px (390) or 28 px (412) strip of the rail, and on the inner screen they leave the
  rail and some chat. This is unchanged code. A sliver of rail beside the panel is accepted. The
  e2e opens the bot settings panel once and takes a screenshot.
- **Computer panel and full-screen overlays** (settings, integrations, calls). These are `fixed` and
  cover the rail, as they cover the drawer today.
- **Board, artifacts and nav-link pages.** These render outside `ShellSidebar` and are unchanged.

### Alternatives rejected

- **Always on, no preference.** This needs one line less, but at 390 and 412 it changes every
  existing mobile spec and screenshot (for example `mobile-sidebar-swipe.spec.ts` and
  `chat-header.spec.ts`). Every upstream merge that touches those specs would then conflict or
  fail. It also gives a 344 px cover screen no way back to the full-width chat. Kept as option
  D1(b).
- **A new preference with a Settings row.** This adds a key, copy and a settings surface for one
  user, when the existing toggle already means "minimize to icons".
- **Lower the 768 breakpoint (or `MOBILE_BREAKPOINT`) so the inner screen gets the desktop
  layout.** That breakpoint lives in `packages/ui-web` and in many `md:` classes. Changing it is a
  wide upstream conflict surface and also moves tablets. It is out of scope.
- **Use the ui-web `Sidebar` icon mode on phones.** Its container is `hidden` below `md` and turns
  into a `Sheet` when `isMobile`. Making it work means editing vendored shadcn code that upstream
  updates.
- **A narrower phone rail (for example 60 px).** This needs new padding and tile sizes in the mini
  roster, header and footer, which are shared with the desktop rail. Kept as option D3 if 72 is too
  wide.
- **Hide the hamburger when the rail shows.** This saves about 44 px of header but breaks the
  drawer's focus restoration (`[data-navigation-trigger]` in `use-mobile-sidebar.ts`). It also
  leaves no way to open the drawer without turning rail mode off, except the swipe.

## Steps

0. **Measure (Nat, on the phone, no code).** In Chrome on each Fold screen, read
   `window.innerWidth` and `innerHeight`, for example from `javascript:alert(innerWidth+'x'+innerHeight)`
   in the address bar or remote DevTools. Record both values in this plan. They fix the e2e
   viewports and D2.
1. **`apps/web/src/pages/shell/sidebar/phone-rail.ts` (new, fork only).**
   - `PHONE_RAIL_MIN_WIDTH`.
   - `usePhoneRailAllowed()`: a `(min-width: …px)` media query through `useEventListener`, and false
     under `desktopBridge()`.
   - A pure `sidebarMini({ collapsed, isMobile, phoneRailAllowed, drawerOpen })` that returns
     whether the roster renders mini.
   - The sidebar folder stays well under the 40-file cap.
2. **`use-sidebar-view.ts`.** Take `phoneRailAllowed` and `drawerOpen`, and replace
   `const mini = collapsed && !isMobile` with `sidebarMini(...)`. Shell already has
   `mobileSidebarOpen` before it calls `useSidebarView`. The rest is untouched. Search is ignored
   while mini, as on desktop.
3. **`shell-sidebar.tsx`.** When `isMobile && phoneRail` (allowed and collapsed):
   - The aside is not `inert` or `aria-hidden` while closed.
   - Its class becomes `w-18` and `translate-x-0` when closed, and the existing drawer width when
     open, with the transition on width as well as transform. `motion-reduce` stays.
   - A 72 px `aria-hidden` spacer `div` (`shrink-0 md:hidden`) sits before the chat column so the
     chat starts after the rail. The scrim already starts at the drawer's width.
   - The roster's scroll area gets `touch-pan-y`, so a horizontal edge swipe that starts on the rail
     is not taken as a scroll.
4. **`sidebar-header.tsx`.** Show the toggle on phones when the rail is allowed: `hidden
   md:inline-flex` becomes conditional. On a phone its click sets the preference and opens or closes
   the drawer as described in Approach step 1. The desktop branch is unchanged.
5. **`Shell.tsx`.** Call `usePhoneRailAllowed()` and pass it to `useSidebarView`, `ShellSidebar` and
   `SidebarHeader`, a few lines. `use-shell-shortcut-actions.ts` is unchanged: on a phone,
   toggle-sidebar and search keep opening the drawer.
6. **Specs** (see Tests), then `pnpm format`, `pnpm checks`, and the unit tests of the touched
   folder with `hub-run`.
7. **Deploy (Nat, not a hub session).** Note that the live checkout still tracks upstream `main`,
   not this fork. Nat updates the checkout and restarts `rakazo.service`, then does the manual check
   below.

Expected diff: one new module and its test, one new e2e spec, and about 40 changed lines across
four existing files. Nothing changes in `packages/`, `apps/mobile` or any existing spec.

## Tests

**Unit, `phone-rail.test.ts` (new):** `sidebarMini` returns:

- desktop collapsed: true;
- phone, rail allowed, collapsed, drawer closed: true. This is the case that is false today.
- phone, rail allowed, drawer open: false;
- phone, rail not allowed: false;
- phone, not collapsed: false.

**E2E, `apps/web/e2e/shell/phone-sidebar-rail.spec.ts` (new).** Setup:

- Run with `hasTouch` and `isMobile` at 344×882, 390×844, 412×915 and the measured inner size
  (690×829 until Step 0 replaces it). Use `test.describe` per viewport.
- Seed through `rpc`: two bots, one marked unread, as `sidebar-mini-resize.spec.ts` does, plus the
  `prepareOnboarding` routes from `mobile-sidebar-swipe.spec.ts`.

Checks:

1. Open the drawer with "Open navigation" and tap "Minimize bots". Expect the drawer to close, the
   `bots-sidebar` width to be 72 px and visible, and `<main>`'s left edge to be at 72 px or more.
   **This step fails on the current code**: the toggle is `hidden` below `md`, and the sidebar is
   `inert` and off screen.
2. The rail tile has the bot's accessible name and an "unread" description. Tapping it navigates to
   `/app/<id>`, sets `aria-current="page"`, and the rail stays.
3. Create (`+`) and the account avatar open their menus from the rail.
4. "Open navigation" opens the drawer at full width with `sidebar-search-trigger` visible. Escape
   returns to the rail and focuses "Open navigation". An edge swipe (the spec's `swipe` helper at
   `[16, 420] → [92, 426]`) also opens it.
5. There is no sideways scroll: `document.documentElement.scrollWidth <= innerWidth`. The composer
   textarea and send button are inside the viewport. Take a screenshot (`captureScreenshot`) with a
   chat open, and one with the bot settings panel open.
6. After a reload the rail is still there. "Show bots" turns rail mode off and opens the drawer.
   After Escape, the bots sidebar is off screen and `inert`, as today.
7. Below `PHONE_RAIL_MIN_WIDTH` (for example 320×640, depending on D2), with the preference set, the
   sidebar stays drawer-only and the toggle is hidden.
8. Narrow content: the gallery fixture `secrets` scenario at 272×882 (the chat width on a 344
   screen) has `scrollLeft` 0 and both cards visible.

The existing specs (`mobile-sidebar-swipe`, `sidebar-mini-resize`, `chat-header`,
`transcript-no-sideways-scroll`) must pass unchanged. The default is drawer-only, so they show the
upstream layout. The web e2e runs in CI and the test lane, not in the hub session. In the
implementation PR's final message, list the specs to run there:
`pnpm test:e2e -- shell/phone-sidebar-rail shell/mobile-sidebar-swipe shell/sidebar-mini-resize chat/chat-header`.

**Manual, on the phone, after Nat deploys:**

- **Cover screen.** Open the drawer, tap "Minimize bots", and check that the rail shows avatars, the
  unread dot and the waiting animation (start a bot that asks a question). Tap a bot to open it.
  Type a long message and check that the composer fits. Long-press a bot for its menu. Swipe from
  the edge. Use the hamburger, then search.
- **Unfold.** The rail is still there, at the inner width.
- **Rotate the inner screen to landscape.** The desktop mini rail shows.
- **Installed PWA (standalone).** Repeat once, and check the rail clears the status bar and gesture
  bar (safe-area padding on `#root`).
- **Turn it off.** "Show bots", then close the drawer: back to today's layout.

## Risks and containment

| Risk                                                                    | Containment                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merge conflicts with upstream in the four touched files                 | The logic is in a new fork-only module. Each existing file changes in a few lines, at a call site or a class string. No `packages/` change and no existing spec edited.                                                          |
| Composer or header too cramped at 272 px                                | The e2e asserts sideways scroll and send visibility at 344. D2 raises the minimum, and D3 is the narrower rail, if needed.                                                                                                      |
| The edge swipe is swallowed by the rail's vertical scroll on a real device | `touch-pan-y` on the rail. The hamburger and "Show bots" remain. Checked by hand on the Fold, because Playwright's synthetic touch does not scroll.                                                                            |
| `inert` and `aria-hidden` no longer hide the closed sidebar in rail mode | Only when the rail is on screen, which is the point. The drawer-only path keeps today's attributes, and e2e check 6 asserts that.                                                                                               |
| Upstream later ships its own phone rail                                 | Drop this fork change in that merge. The preference key is upstream's own, so there is nothing to migrate.                                                                                                                      |
| Electron narrow windows                                                 | Excluded by `desktopBridge()`. Unchanged.                                                                                                                                                                                        |
| PWA and safe areas                                                      | The rail lives inside `#root`, which already pads with `env(safe-area-inset-*)`. `lockStandaloneZoom` is unrelated. Checked by hand in standalone mode.                                                                         |

## Out of scope

- The Expo app (`apps/mobile`), Electron narrow windows, and `packages/ui-web`, including the 768
  breakpoint.
- A wider tablet-like layout for the unfolded screen (full sidebar below 768).
- Drag-to-resize on phones, and reordering by drag in the rail on touch.
- Changing how approvals, notifications or the needs-you status work. The rail only shows what the
  roster already shows.
- Anything upstream (`elie222/rakazo`), and any deploy.

## Decisions for Nat

- **D1. On by default or opt-in.**
  - (a) **Recommended:** opt-in with the existing "Minimize bots" toggle in the phone drawer, stored
    per browser. Existing behaviour and specs are unchanged until he taps it once.
  - (b) Always on at phone widths at or above D2, with no way to turn it off. This changes upstream
    mobile specs and screenshots, which the fork then has to keep updated.
- **D2. Minimum width for the rail** (`PHONE_RAIL_MIN_WIDTH`).
  - (a) **Recommended:** 340, so every Fold cover screen (about 344 and up) gets it, at a chat width
    of 272 or more.
  - (b) 400, so only the wider covers (about 412) and the inner screen get it, at a chat width of
    328 or more. Step 0's measurement may settle it.
- **D3. Rail width.**
  - (a) **Recommended:** the existing 72 px, reused unchanged.
  - (b) 60 px on phones only. This saves 12 px but needs phone-only sizes in the shared mini roster,
    header and footer, which means more diff and more conflict risk.
