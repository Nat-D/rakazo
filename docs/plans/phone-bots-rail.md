# Plan: a bots rail on phone widths (fork only)

Status: revision 3, implemented in PR #14 with D1–D6 all (a). On 5 Dec 2026 Nat changed D4 to (b):
the 768 px and wider mini rail names its avatars too (see [D4](#decisions-for-nat)). Nat asked for
this on 4 Dec 2026. The change is for the fork `Nat-D/rakazo` only. Nothing is offered upstream.

## What changed in revision 3

Revision 3 answers the plan review (opus T-2872, with notes from sonnet). Nat's requirements from
revision 2 are unchanged: the rail stays 72 px, and each name sits under its avatar in `text-caption`
on one line with an ellipsis, never widening the rail. The full name stays in the accessible name and
the hover `title`.

Each review point was checked against the code on this branch before the plan was edited:

| # | Review point | Checked in the code | Result |
| - | ------------ | ------------------- | ------ |
| 1 | The rail would paint over right panels and the computer overlay | `shell-sidebar.tsx:171` aside `z-40`; `resizable-side-panel.tsx:145` panel `z-20`, `absolute end-0 w-full max-w-[384px]` below 768; `computer-overlay.tsx:82` `fixed inset-0 z-30`. All three sit in `shell-root`'s stacking context (`Shell.tsx:632` has no z-index). | **Correct.** Revision 2's Space cost text was wrong about right panels and the computer overlay. It was right about settings, integrations and calls: settings is a modal `Dialog` (`SettingsOverlay.tsx`), and the call screens are `fixed inset-0 z-50`. New: [Layering](#layering-panels-and-the-computer-overlay), D6, Step 3c, checks 15–16. |
| 2 | The `mobile-sidebar-swipe-edge` strip would block the first 32 px of chat | `chat-column.tsx:43-48`: `absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden` inside `<main>`. | **Correct**, with one precision: the strip runs from 64 px below the top to 80 px above the bottom, not the full height. It does not detect the swipe. The swipe is read by capture touch handlers on `shell-root` (`use-mobile-sidebar.ts:53-81`, spread at `Shell.tsx:633`) that only test `clientX <= 32`. The strip only stops the transcript from taking the gesture (`touch-none`). New: [Edge swipe with the rail](#edge-swipe-with-the-rail), Step 3d, check 4. |
| 2b | (sonnet) The 32 px edge zone overlaps rail tiles: is a touch a tap or a swipe? | Same handlers. | **Correct**, it overlaps. Resolved in [Edge swipe with the rail](#edge-swipe-with-the-rail). |
| 3 | Tiles are `draggable`, so long-press may start a drag on Android Chrome | `sidebar-roster.tsx:320`: `draggable={item.kind === "bot"}`. | **Correct** for bot tiles. It is not new: the drawer rows already use the same trigger on phones today. A manual check is added, with a fallback. |
| 4 | The 1 px `border-e` leaves 71 px of content | The phone class at `shell-sidebar.tsx:171` has `border-e`. Tailwind's preflight sets `box-sizing: border-box`. | **Correct.** The label box is 47 px, not 48. Numbers are fixed below, and check 10 compares measured boxes. |
| 5 | `isMobile: true` is unsupported in Firefox | `apps/web/playwright.config.ts:108` has one project, `chromium`. `mobile-sidebar-swipe.spec.ts` and two chat specs already use `isMobile: true`. | **Does not apply today**: web e2e runs no Firefox project. One guard line is added to the spec setup in case one is added. |
| 6 | (sonnet) `mini` flips back as soon as the drawer starts to close | Revision 2's `sidebarMini` took `drawerOpen` directly. | **Correct.** The flip is now delayed until the close transition ends (Step 2). |

Nothing else changed.

## What changed in revision 2

Nat added two requirements on 4 Dec 2026 (16:32 and 16:33):

1. Each bot's name shows below its avatar in the phone rail, not only the icon.
2. The rail stays narrow. The name is small, on one line or a short clamp, and never widens the
   rail. The avatar plus a small margin sets the rail's width, not the name.

The new section "Names under the icons" covers both. It gives:

- the label's type token and line height;
- the truncation rule, with the 2-line clamp considered (D5);
- how the full name is still reachable;
- the rail and chat widths;
- short, long and Thai names;
- where the badges sit;
- whether the 768 px and wider mini rail also gets names (D4).

The Space cost section, the Steps, the Tests, the Risks and the Decisions are updated to match.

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

### Names under the icons

The phone rail shows each bot's or group's name under its avatar. There is already a pattern for
this: the `tiles` roster density (`sidebar-roster.tsx`) renders a name under a 56 px avatar with
`w-full truncate text-center`. The phone rail reuses that pattern at a smaller size, inside the
existing mini tile.

- **Type.** The label uses the web app's smallest existing token, `text-caption`. That is 11 px with
  a 16 px line height (`DESIGN.md`, `packages/ui-web/src/styles.css`). It uses `font-medium`, and
  `font-semibold` when the chat is unread, the same weights as the tiles label. Its colour is
  `text-foreground`. The tablet rule in `apps/web/src/styles.css`
  (`pointer: coarse`, 700–1200 px wide, at least 500 px tall) raises `text-caption` to 12/16. That
  rule matches the Fold's inner screen if it is 700 px or wider (Fold 6 and 7), so the label is
  12/16 there and 11/16 on the cover. No new token is added.
- **Tile layout (phone rail only).** The mini tile changes:
  - before: `mx-auto size-12 justify-center`, a 48 × 48 square;
  - after: `w-full flex-col items-center gap-0.5 rounded-xl px-0.5 py-1`.
  - The avatar stays 40 px. The label sits below it.
  - The tile is 4 + 40 + 2 + 16 + 4 = **66 px tall** (48 today).
  - The selected and hover background covers the avatar and the name together.
- **Width is fixed by the column, never by the name.** The rail stays at **72 px**
  (`BOTS_SIDEBAR_MINI_WIDTH`), unchanged:
  - The phone aside keeps its 1 px `border-e` and is `border-box`, so its content box is 71 px.
  - The roster's scroll area pads 10 px on each side (`px-2.5`, `shell-sidebar.tsx:265`), which
    leaves a 51 px tile.
  - With the tile's 2 px side padding, the label box is **47 px**, about the avatar's width plus a
    small margin. (Revision 2 said 48 px and forgot the border.)
  - The label is `w-full min-w-0`, so it can only shrink inside the tile. The aside's width comes
    from the class (`w-18`), not from its content.
  - 47 px holds about 7 Latin characters at 11 px, for example "Research" or "Pins Lead".
- **Truncation: one line with an ellipsis (D5, recommended).**
  - The label is `whitespace-nowrap text-ellipsis overflow-x-clip`, not Tailwind's `truncate`.
    `truncate` sets `overflow: hidden` on both axes, which can cut off Thai marks above and below
    the line inside a 16 px line box. `overflow-x: clip` hides only the horizontal overflow, and
    `text-overflow: ellipsis` still applies with it.
  - A 2-line clamp (`line-clamp-2`) was considered. It shows about 15 characters instead of 7, but:
    - It adds 16 px to every tile, so about 8 bots fit on an 882 px tall cover screen instead of 10.
    - It needs `overflow: hidden`, with the same clipping problem for Thai marks.
    - Thai has no spaces, so the break falls wherever the dictionary puts it, often leaving a
      fragment on the second line.
  - One line keeps every tile the same height.
- **Very short names** ("A", "Ops") are centred under the avatar. **Very long names** end in "…"
  within the 47 px box. The rail and the tile keep their widths.
- **Empty names.** The label line is always rendered with `min-h-4`, so a group whose name is empty
  keeps the same tile height. Groups use the same `item.chat.name` the drawer already shows.
- **Non-Latin names.**
  - The label has `dir="auto"`, as the roster's other names do, so Hebrew or Arabic names read the
    right way.
  - Thai names ("ผู้ช่วยวิจัย") keep their marks above and below because only the horizontal axis is
    clipped. Android falls back to Noto Sans Thai at the same 11 px, and the 16 px line height
    leaves room for one level of marks. An e2e case takes a screenshot of this.
  - CJK names show about 4 characters.
  - Emoji count as one character each.
- **The full name is still reachable.**
  - The tile already has `aria-label={item.chat.name}` in mini mode. That stays the full name, so
    screen readers read the full name, unread state and status as they do now.
  - The visible label is `aria-hidden`, so it is not read twice.
  - The tile gets `title={item.chat.name}` for mouse users.
  - The existing mini hover tooltip (`TooltipContent`, full name and status) stays for a mouse or
    stylus.
  - On touch:
    - Tapping opens the chat, and the chat header chip shows the full name.
    - The drawer (hamburger or swipe) lists full names.
    - Long-press keeps opening the chat's context menu, as it does today. It does not show a
      tooltip, because a second long-press action would fight the menu.
    - Bot tiles are `draggable` (`sidebar-roster.tsx:320`, for roster reordering), and Chrome on
      Android can start an HTML5 drag on long-press. The drawer rows use the same trigger today, so
      this is not new. The manual check covers it. If long-press starts a drag instead of opening the
      menu, the fix is one condition: `draggable` is false in the phone rail. Drag reordering on
      touch is already out of scope.
- **Badges do not collide with the label.**
  - The unread dot (`-end-0.5 top-0`) and the error dot (`-end-0.5 bottom-0`) are positioned inside
    the avatar's own `relative` wrapper. They stay on the avatar's corners, above the label's
    2 px gap.
  - The waiting and working marks are drawn by `BotAvatar` itself.
  - The label sits outside that wrapper, so neither dot can overlap it. The e2e checks that the
    boxes do not intersect.
- **Width and chat on the Fold.** The labels do not change the rail width, so the table below
  holds:
  - **cover screen:** 272 px of chat at 344 wide, 340 at 412;
  - **unfolded screen:** about 618 px at 690 wide, 678 at 750.
  - The cost of the names is height, not width: fewer tiles per screen, and the rail scrolls.
- **The 768 px and wider mini rail (D4). Nat chose D4(b) on 5 Dec 2026:** it uses the same
  `RailLabel` and tile as the phone rail, on desktop browsers, Electron and the unfolded phone in
  landscape. It keeps its hover tooltip, so its tiles get no native `title` (that would show the
  name twice). The rest of this bullet is the original D4(a) reasoning, kept for the record.
  - Recommended at revision 3: it stays icon-only, as today. On desktop, the hover tooltip already
    shows the name. Upstream's `sidebar-mini-resize.spec.ts` and its screenshots stay valid. It also keeps the
    roster change to one condition.
  - The cost: on the unfolded Fold in landscape (desktop layout), the names disappear when Nat
    rotates the phone.
  - D4(b) labels both rails with the same markup.

### Space cost

The rail is 72 px, reused as is. The names fit inside it (see above). The chat column is the
viewport minus 72:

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
- **Right panels (bot settings, pages, create group) and the computer overlay.** Revision 2 said
  these cover the rail. **That was wrong**: the aside is `z-40`, the panel `z-20` and the computer
  overlay `z-30`, so a rail left as it is would paint over them. See the next section.
- **Settings, integrations and calls.** These do cover the rail. Settings and integrations are modal
  `Dialog`s in a portal, and the call screens are `fixed inset-0 z-50`. No change is needed.
- **Board, artifacts and nav-link pages.** These render outside `ShellSidebar` and are unchanged.

### Layering: panels and the computer overlay

**The problem (review point 1, confirmed).** All of these sit in `shell-root`'s stacking context:

- the phone aside: `absolute start-0 z-40` (`shell-sidebar.tsx:171`);
- the right side panel: `absolute end-0 z-20`, `w-full max-w-[384px]` below 768
  (`resizable-side-panel.tsx:145`, rendered by `ShellSidePanel` at `Shell.tsx:849`);
- the computer overlay: `fixed inset-0 z-30` (`computer-overlay.tsx:82`).

Today the closed drawer is off screen, so the order never shows. A rail left at `z-40` would:

- at 344–412 wide, paint over the leading 66 px (390) or 44 px (412) of the panel, where its header
  and Back control sit;
- paint over the leading 72 px of the full-screen computer;
- stay tappable while `<main>` is `inert` under a covering panel (`chat-column.tsx:39`).

**Chosen approach (D6(a)): the closed rail sits below panels and overlays, and is inert whenever
`<main>` is.**

- While the drawer is closed in rail mode, the aside is `z-10` instead of `z-40`. That is still
  above `<main>`, which has no z-index of its own, and below the panel (`z-20`), the scrim and the
  computer overlay (`z-30`). The open drawer keeps `z-40`, as today. During the close transition it
  stays `z-40` until the transition ends (same timer as Step 2), so it does not slip under the
  fading scrim.
- The rail is `inert` and `aria-hidden` while `panelCoversChat || computerOpen`. Shell already
  holds both values (`Shell.tsx:189`, `:213`). That is the same rule that makes `<main>` inert under
  a covering panel, so the leading sliver of rail left beside the panel (6 px at 390, 28 px at 412)
  behaves like the chat sliver does today: visible, not interactive.
- On the inner screen (about 690 wide) the panel is an overlay but does not cover the chat, and it
  starts at 306 px. It does not touch the rail, so the rail stays usable, like the chat.
- Between 432 and 455 px wide, the panel overlaps part of the rail without counting as covering
  (`covering` uses the full viewport width below 768). There the panel is drawn over the rail,
  which is enough. The visible part of the rail stays usable, as the chat does.
- No change to `resizable-side-panel.tsx` or `computer-overlay.tsx`. The change is in
  `shell-sidebar.tsx` (class and `inert`) and `Shell.tsx` (passing `panelCoversChat` and
  `computerOpen`).

**Rejected alternatives** (D6(b) and (c)):

- **The panel starts after the rail.** At 390 the panel would be 318 px, below its own
  `MIN_WIDTH` of 320 and narrower than today on every phone. It changes `resizable-side-panel.tsx`,
  an upstream file with its own width maths.
- **Hide the rail and its spacer while a panel or the computer is open.** The chat column then
  grows by 72 px behind the panel and re-wraps the transcript every time a panel opens or closes.
  On the inner screen, where the chat stays visible beside the panel, it visibly jumps.

### Edge swipe with the rail

**The problem (review point 2, confirmed).** The strip `mobile-sidebar-swipe-edge`
(`chat-column.tsx:43-48`, `absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden`) lives
inside `<main>`. With the rail, `<main>` starts at 72 px, so the strip covers x 72–104 between the
header and the composer. There it takes taps and makes vertical drags dead (`touch-none`), and it is
no longer at the screen edge, so it no longer helps the swipe.

**What the strip does.** It does not detect the swipe. The capture handlers on `shell-root`
(`use-mobile-sidebar.ts:53-81`) start a swipe for any touch with `clientX <= 32`, wherever it lands.
The strip only makes sure the transcript does not claim that touch as a scroll and cancel it.

**Fix.**

- `ChatColumn` takes a `swipeEdge` boolean and renders the strip only when it is true. Shell passes
  `!phoneRailShown`, so the strip is unchanged in drawer-only mode and gone in rail mode. This is
  one prop and one condition in `chat-column.tsx`.
- In rail mode the first 32 px are the rail itself. The aside and the roster's scroll area get
  `touch-pan-y`: the browser handles only vertical scrolling there, so a horizontal move reaches
  `touchend` instead of `touchcancel`. That is the job the strip did.
- The swipe logic in `use-mobile-sidebar.ts` is unchanged.

**Tap or swipe on a tile at the edge (sonnet's note).** The rail's tiles span x 10–61, so a touch
at x ≤ 32 often starts on a tile. The two are told apart by distance, with no new code:

- The swipe handler opens the drawer only on `touchend` with at least 56 px of inward movement and
  more horizontal than 1.25 × vertical. A tap moves a few pixels, so the handler does nothing, and
  the tile gets its `click` and opens the chat.
- A 56 px horizontal move is far past the browser's tap slop, so Chrome sends no `click` to the
  tile. The drawer opens and the chat does not change.
- A vertical drag starting on the rail scrolls the rail (`touch-pan-y`), and the handler ignores it.
- A long-press opens the context menu. If the finger then slides 56 px inward, the drawer would
  open under the menu. This is accepted: the menu is modal, and both close with Escape or a tap
  outside.

### Close transition

Review note 6 (sonnet) is right: in revision 2, `mini` followed `drawerOpen`, so it turned back on
the moment the drawer started to close. The full roster then became 72 px tiles while the column
was still animating down from 316 px.

- **On close:** the roster stays full (not mini) until the width transition ends, then turns mini.
  Shell keeps a `drawerClosing` flag. It is set when `mobileSidebarOpen` goes false in rail mode and
  cleared by `useTimeout` (`@rakazo/chat-ui/hooks`) after the transition's 200 ms, or at once under
  `prefers-reduced-motion`, where no transition runs. A timer is used instead of `transitionend`
  because `transitionend` never fires when the transition is off. `sidebarMini` takes
  `drawerShown = mobileSidebarOpen || drawerClosing`.
- **On open:** `mini` turns off at once. The full rows lay out inside a column that grows from 72
  px. The aside clips its overflow (`overflow-hidden`, added to the phone class if missing), so the
  rows are revealed rather than squeezed. This is accepted: it is the same reveal the drawer does
  today, sliding in from off screen.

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
1. **`apps/web/src/pages/shell/sidebar/phone-rail.tsx` (new, fork only).**
   - `PHONE_RAIL_MIN_WIDTH`.
   - `usePhoneRailAllowed()`: a `(min-width: …px)` media query through `useEventListener`, and false
     under `desktopBridge()`.
   - A pure `sidebarMini({ collapsed, isMobile, phoneRailAllowed, drawerShown })` that returns
     whether the roster renders mini. `drawerShown` is `mobileSidebarOpen || drawerClosing`
     ([Close transition](#close-transition)).
   - The sidebar folder stays well under the 40-file cap.
2. **`use-sidebar-view.ts`.** Take `phoneRailAllowed` and `drawerShown`, and replace
   `const mini = collapsed && !isMobile` with `sidebarMini(...)`. Shell already has
   `mobileSidebarOpen` before it calls `useSidebarView`; it adds `drawerClosing`, cleared by
   `useTimeout` 200 ms after the drawer closes in rail mode (0 under reduced motion). The rest is
   untouched. Search is ignored while mini, as on desktop.
3. **`shell-sidebar.tsx`.** When `isMobile && phoneRail` (allowed and collapsed):
   - The aside is not `inert` or `aria-hidden` while closed, except while covered (3c).
   - Its class becomes `w-18` and `translate-x-0` when closed, and the existing drawer width when
     open, with the transition on width as well as transform. `motion-reduce` stays.
   - A 72 px `aria-hidden` spacer `div` (`shrink-0 md:hidden`) sits before the chat column so the
     chat starts after the rail. The scrim already starts at the drawer's width.
   - The aside and the roster's scroll area get `touch-pan-y`, so a horizontal edge swipe that
     starts on the rail is not taken as a scroll ([Edge swipe with the rail](#edge-swipe-with-the-rail)).
   - **3c. Layering (D6(a)).** While closed (and not closing), the aside is `z-10` instead of
     `z-40`, so the right panel (`z-20`) and the computer overlay (`z-30`) paint over it. It takes a
     `covered` prop and is `inert` and `aria-hidden` while `covered` is true. The phone class gets
     `overflow-hidden` if it lacks it. About 6 lines.
4. **`sidebar-header.tsx`.** Show the toggle on phones when the rail is allowed: `hidden
   md:inline-flex` becomes conditional. On a phone its click sets the preference and opens or closes
   the drawer as described in Approach step 1. The desktop branch is unchanged.
4b. **Names in the rail.**
   - **`phone-rail.tsx`.** It also holds a small `RailLabel` component:
     `aria-hidden`, `dir="auto"`, `data-rail-label`, and
     `min-h-4 w-full min-w-0 whitespace-nowrap text-ellipsis overflow-x-clip text-center
     text-caption`, with the weight following unread.
   - **`sidebar-roster.tsx`.** Under D4(b) every mini tile is labelled. A `phoneRail` boolean
     (true for the phone rail) only adds the `title`. When `mini`:
     - the trigger uses the tile classes from "Names under the icons", and gets `title` in the
       phone rail;
     - `<RailLabel>` renders after the avatar wrapper.
   - About 8 changed lines in the roster. The avatar wrapper, its dots and the tooltip are
     unchanged.
   - **3d. `chat-column.tsx`.** A `swipeEdge` prop. The `mobile-sidebar-swipe-edge` strip renders
     only when `!drawerOpen && swipeEdge`. About 3 lines.
5. **`Shell.tsx`.** Call `usePhoneRailAllowed()` and pass it to `useSidebarView`, `ShellSidebar` and
   `SidebarHeader`. Keep `drawerClosing` (Step 2). Pass `covered={panelCoversChat || computerOpen}`
   to `ShellSidebar` and `swipeEdge={!phoneRailShown}` to `ChatColumn`. About 12 lines. `use-shell-shortcut-actions.ts` is unchanged: on a phone,
   toggle-sidebar and search keep opening the drawer.
6. **Specs** (see Tests), then `pnpm format`, `pnpm checks`, and the unit tests of the touched
   folder with `hub-run`.
7. **Deploy (Nat, not a hub session).** Note that the live checkout still tracks upstream `main`,
   not this fork. Nat updates the checkout and restarts `rakazo.service`, then does the manual check
   below.

Expected diff: one new module and its test, one new e2e spec, and about 70 changed lines across six
existing files: `use-sidebar-view.ts`, `shell-sidebar.tsx`, `sidebar-header.tsx`,
`sidebar-roster.tsx` (names), `Shell.tsx` and `chat-column.tsx` (swipe strip). Nothing changes in
`packages/`, `apps/mobile`, `resizable-side-panel.tsx`, `computer-overlay.tsx`,
`use-mobile-sidebar.ts` or any existing spec.

## Tests

**Unit, `phone-rail.test.tsx` (new):** `sidebarMini` returns:

- desktop collapsed: true;
- phone, rail allowed, collapsed, drawer closed: true. This is the case that is false today.
- phone, rail allowed, drawer open: false;
- phone, rail allowed, drawer closed but still closing: false, so the roster does not turn mini
  mid-transition;
- phone, rail not allowed: false;
- phone, not collapsed: false.

**E2E, `apps/web/e2e/shell/phone-sidebar-rail.spec.ts` (new).** Setup:

- Run with `hasTouch` and `isMobile` at 344×882, 390×844, 412×915 and the measured inner size
  (690×829 until Step 0 replaces it). Use `test.describe` per viewport.
- Seed through `rpc`: two bots, one marked unread, as `sidebar-mini-resize.spec.ts` does, plus the
  `prepareOnboarding` routes from `mobile-sidebar-swipe.spec.ts`. One chat has enough messages that
  its `[data-testid="transcript"]` scrolls.
- `isMobile` is not supported in Firefox. The web e2e config runs only `chromium` today
  (`playwright.config.ts:108`), so this is a guard for later: the spec starts with
  `test.skip(({ browserName }) => browserName !== "chromium", "isMobile and CDP need Chromium")`.

Checks:

1. Open the drawer with "Open navigation" and tap "Minimize bots". Expect the drawer to close, the
   `bots-sidebar` width to be 72 px and visible, and `<main>`'s left edge to be at 72 px or more.
   **This step fails on the current code**: the toggle is `hidden` below `md`, and the sidebar is
   `inert` and off screen.
2. The rail tile has the bot's accessible name and an "unread" description. Tapping it navigates to
   `/app/<id>`, sets `aria-current="page"`, and the rail stays.
3. Create (`+`) and the account avatar open their menus from the rail.
4. **Drawer and edge swipe in rail mode.** This is the edge-swipe test for rail mode. It lives in
   the new spec because `mobile-sidebar-swipe.spec.ts` runs drawer-only, where x 80 is ordinary
   chat and the strip is still at the edge. That spec stays unchanged and keeps covering the
   drawer-only strip.
   - "Open navigation" opens the drawer at full width with `sidebar-search-trigger` visible. Escape
     returns to the rail and focuses "Open navigation".
   - `mobile-sidebar-swipe-edge` has count 0 in rail mode.
   - An edge swipe that starts on a rail tile (the `swipe` helper, copied from
     `mobile-sidebar-swipe.spec.ts`, from `[16, tileY]` to `[92, tileY + 6]`) opens the drawer.
   - **A vertical drag at x 80 scrolls the transcript.** `document.elementFromPoint(80, 420)` is
     inside `[data-testid="transcript"]`. A CDP `Input.synthesizeScrollGesture` at `{ x: 80, y: 420,
     yDistance: 300, gestureSourceType: "touch" }` changes the transcript's `scrollTop`. The CDP
     session is opened as `group-chats.spec.ts` does. **This fails on the current code with the
     rail**, because the strip would sit at x 72–104 with `touch-action: none`.
   - **A tap on a tile at the edge opens the chat and not the drawer.** `page.touchscreen.tap(16,
     tileY)` navigates to that bot and "Close navigation" has count 0. The synthetic `swipe` helper
     sends no `click`, so whether a real 56 px swipe also suppresses the tile's click is a manual
     check.
5. There is no sideways scroll: `document.documentElement.scrollWidth <= innerWidth`. The composer
   textarea and send button are inside the viewport. Take a screenshot (`captureScreenshot`) with a
   chat open. The bot settings screenshot is taken in check 15.
6. After a reload the rail is still there. "Show bots" turns rail mode off and opens the drawer.
   After Escape, the bots sidebar is off screen and `inert`, as today.
7. Below `PHONE_RAIL_MIN_WIDTH` (for example 320×640, depending on D2), with the preference set, the
   sidebar stays drawer-only and the toggle is hidden.
8. Narrow content: the gallery fixture `secrets` scenario at 272×882 (the chat width on a 344
   screen) has `scrollLeft` 0 and both cards visible.

Name cases, in the same spec. Seed bots named:

- "Research" (unread);
- "A";
- "Quarterly research assistant for the northern region accounts" (62 characters);
- "ผู้ช่วยวิจัยภาษาไทย" (Thai).

All of them fail on the current code, where no rail renders below 768 px.

9. **Label under each avatar.** Every rail tile has exactly one visible `[data-rail-label]` whose
   text is the chat's name. The label box's top is at or below the bottom of the tile's avatar
   (`boundingBox`), and it is horizontally inside the tile.
10. **Long name truncates without widening the rail.**
    - `bots-sidebar` has computed `width` `72px` (`toHaveCSS`), the same value as before the
      long-named bot was added.
    - The long label's `scrollWidth > clientWidth`.
    - The label has `text-overflow: ellipsis` and `white-space: nowrap`.
    - Measured boxes, not a fixed figure: the label's `boundingBox` lies within the tile's
      `boundingBox` (left ≥ tile left, right ≤ tile right), and the tile's lies within the aside's
      content box (`clientLeft` and `clientWidth`, which leave out the 1 px `border-e`). The label is
      expected to be 47 px wide, but the test does not hard-code it.
    - The long name's tile is the same height as "A"'s tile.
11. **Full name in the accessible name.** The long name's tile `toHaveAccessibleName` is the full
    62-character name, its `title` is the full name, and the unread tile's accessible description
    still contains "unread".
12. **Badges clear the label.** On the unread tile, the `[data-roster-unread-dot]` box does not
    intersect the `[data-rail-label]` box.
13. **Thai.** The Thai label has computed `overflow-y: visible` and the rail is still 72 px. Take a
    screenshot (`phone-rail-thai-label`) so a reviewer can see the marks above and below are intact.
14. **Wide screen per D4 (b, chosen 5 Dec 2026).** At 1400×900 (mouse) and 829×690 (touch, the
    unfolded phone in landscape) with the sidebar collapsed, checks 9–12 and 13's `overflow-y` are
    repeated, the header and footer actions still open, a 1400 px mouse hover still shows the
    tooltip beside the tile, and the tiles carry no `title`. A 15-bot roster at 1400×700 scrolls
    between the header and footer, and dragging a tile onto another still reorders.
    `sidebar-mini-resize.spec.ts` also checks the label in its existing mini rail steps.

Layering cases (D6), at 390×844 and 412×915 in rail mode. Both fail on the current layering, where
the aside is `z-40` and not inert:

15. **A right panel paints over the rail.** Open bot settings from the chat header. Then:
    - For the panel's "Close panel" control, and for the leading Back control of a bot settings
      sub-view, `document.elementFromPoint` at the control's centre returns that control or a
      descendant. Panels on a phone start at x 6 (390) or 28 (412), so the leading controls are the
      ones the rail would have covered.
    - The aside has the `inert` attribute and `aria-hidden="true"`. At 412, where 28 px of rail stay
      visible, `page.touchscreen.tap(18, tileY)` on the visible part of a tile does not change the
      URL.
    - Tapping "Close panel" closes the panel, after which the aside has no `inert` and a tile tap
      works again.
    - Take a screenshot (`phone-rail-panel-open`). It replaces check 5's bot settings screenshot.
16. **The computer overlay paints over the rail.** Open the computer overlay with the routes
    `computers/computer-needs-you-card.spec.ts` uses. `elementFromPoint` at the centre of the
    overlay's close control (`[data-computer-close]`) and at `(36, 420)` both land inside
    `computer-viewport`, and the aside is `inert`. After closing the overlay, the aside is not
    `inert`.

The close transition (Step 2) is covered by the unit case "drawer closed but still closing" in
`phone-rail.test.tsx`. No e2e asserts timing.

`phone-rail.test.tsx` also renders `RailLabel` once to check its classes and attributes:
`aria-hidden`, `dir="auto"`, and the one-line truncation classes, not `line-clamp` or `truncate`.

The existing specs (`mobile-sidebar-swipe`, `sidebar-mini-resize`, `chat-header`,
`transcript-no-sideways-scroll`) must pass unchanged. The default is drawer-only, so they show the
upstream layout. The web e2e runs in CI and the test lane, not in the hub session. In the
implementation PR's final message, list the specs to run there:
`pnpm test:e2e -- shell/phone-sidebar-rail shell/mobile-sidebar-swipe shell/sidebar-mini-resize chat/chat-header`.

**Manual, on the phone, after Nat deploys:**

- **Cover screen.** Open the drawer, tap "Minimize bots", and check that the rail shows avatars, the
  unread dot and the waiting animation (start a bot that asks a question). Check that each name is
  readable under its avatar, that long names end in "…", and that the rail is no wider than the
  avatars plus a small margin. Tap a bot to open it.
  Type a long message and check that the composer fits. Swipe from the edge. Use the hamburger,
  then search.
- **Long-press on a rail tile.** Hold a bot tile: the chat's context menu opens, and no drag ghost
  appears. Bot tiles are `draggable`, and Chrome on Android can start an HTML5 drag on long-press.
  If it drags instead, set `draggable` false in the phone rail (see Names under the icons).
- **Edge: tap versus swipe.** Tap the first tile with a thumb at the very edge: the chat opens, not
  the drawer. Swipe from the same tile into the chat: the drawer opens and the open chat does not
  change. Drag vertically in the chat just right of the rail: the transcript scrolls.
- **Panels and the computer.** Open bot settings on the cover screen: its header and Back are fully
  visible and tappable, and the sliver of rail beside it does nothing when tapped. Open a bot's
  computer: it covers the whole screen, rail included.
- **Close transition.** Open the drawer from the rail and close it: the full list slides back and
  the tiles appear once it has finished, with no squeezed rows.
- **Unfold.** The rail is still there, at the inner width.
- **Rotate the inner screen to landscape.** The desktop mini rail shows.
- **Installed PWA (standalone).** Repeat once, and check the rail clears the status bar and gesture
  bar (safe-area padding on `#root`).
- **Turn it off.** "Show bots", then close the drawer: back to today's layout.

## Risks and containment

| Risk                                                                    | Containment                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merge conflicts with upstream in the six touched files                  | The logic is in a new fork-only module. Each existing file changes in a few lines, at a call site or a class string. No `packages/` change and no existing spec edited.                                                          |
| Composer or header too cramped at 272 px                                | The e2e asserts sideways scroll and send visibility at 344. D2 raises the minimum, and D3 is the narrower rail, if needed.                                                                                                      |
| The edge swipe is swallowed by the rail's vertical scroll on a real device | `touch-pan-y` on the rail. The hamburger and "Show bots" remain. Checked by hand on the Fold, because Playwright's synthetic touch does not scroll.                                                                            |
| `inert` and `aria-hidden` no longer hide the closed sidebar in rail mode | Only when the rail is on screen and nothing covers it, which is the point. Under a covering panel or the computer it is inert again (D6, checks 15–16). The drawer-only path keeps today's attributes, and e2e check 6 asserts that.                                                                                               |
| Upstream later ships its own phone rail                                 | Drop this fork change in that merge. The preference key is upstream's own, so there is nothing to migrate.                                                                                                                      |
| 11 px names are hard to read at arm's length                            | The token is the smallest size in the app's type scale. If it is too small on the cover screen, use `text-label` (12/16) instead, which costs about one character per name. The width stays 72 px. Decide this in the manual check, not in code review.            |
| Thai or other tall scripts clipped in the label                         | `overflow-x-clip` instead of `truncate`, so nothing is clipped vertically. Check 13 takes a screenshot of it.                                                                                                                 |
| Labels make the rail list longer                                        | The tiles are 66 px instead of 48, so about 10 instead of 14 fit on the cover screen. The rail scrolls, as the desktop rail does. D5(a) keeps every tile one line high.                                                       |
| The rail paints over right panels and the computer overlay (review point 1) | D6(a): the closed rail is `z-10`, below the panel (`z-20`) and the computer overlay (`z-30`), and `inert` while `panelCoversChat \|\| computerOpen`, the same rule as `<main>`. Checks 15 and 16 hit-test the panel's and overlay's close controls and assert the rail is inert. |
| The swipe strip in `<main>` blocks the first 32 px of chat (review point 2) | Not rendered in rail mode (`swipeEdge` prop on `ChatColumn`). The swipe is detected on `shell-root`, so it still works. `touch-pan-y` on the rail does the strip's job. Check 4 scrolls the transcript at x 80. |
| A tap on an edge tile is read as a swipe, or the reverse                 | Distance tells them apart: the drawer opens only after 56 px inward, far past the tap slop. Check 4 taps a tile at x 16. The swipe's click suppression is checked by hand.                                                    |
| Long-press starts a drag instead of the menu (bot tiles are `draggable`) | Same trigger as today's drawer rows. Manual check. If it drags, `draggable` is false in the phone rail.                                                                                                                          |
| The roster turns mini while the drawer is still closing                 | `drawerClosing` keeps it full for the 200 ms transition (`useTimeout`, 0 under reduced motion). Unit-tested.                                                                                                                     |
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
    header and footer, which means more diff and more conflict risk. It also shrinks the name label
    to about 35 px (after the 1 px border), about 5 characters.
- **D4. Names on the 768 px and wider mini rail too. Chosen: (b), by Nat on 5 Dec 2026**
  (replacing his earlier choice of (a)).
  - (a) Recommended at revision 3: phone rail only. The desktop rail stays icon-only with its hover
    tooltip, and upstream's mini-rail spec and screenshots are untouched. On the Fold, the names
    disappear in landscape.
  - (b) **Chosen.** Both rails. The look is the same everywhere, including the Fold in landscape.
    The desktop tiles also grow to 66 px, and the fork's desktop screenshots change. The desktop
    tiles keep the hover tooltip and get no native `title`.
- **D5. Name truncation.**
  - (a) **Recommended:** one line with an ellipsis. It shows about 7 Latin characters, every tile
    is the same height, and Thai marks are safe.
  - (b) A 2-line clamp. It shows about 15 characters, but tiles are 82 px tall, about 8 bots fit
    per cover screen, and Thai text may be clipped or broken at odd points.
- **D6. How the rail layers with right panels and the computer overlay.**
  - (a) **Recommended:** the closed rail sits below them (`z-10`) and is inert while they cover the
    chat. Panels keep today's width and position. On a 390 or 412 cover screen a 6 or 28 px sliver
    of rail shows beside a panel and does nothing, as the chat sliver does today. Only
    `shell-sidebar.tsx` and `Shell.tsx` change.
  - (b) The panel starts after the rail. Nothing overlaps, but every phone panel loses 72 px (318 px
    at 390, below the panel's 320 px minimum), and `resizable-side-panel.tsx`, an upstream file,
    changes.
  - (c) The rail and its spacer hide while a panel or the computer is open. No sliver shows, but the
    chat re-wraps behind every panel, and on the inner screen it jumps by 72 px each time.
