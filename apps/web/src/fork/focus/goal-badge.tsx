import { useLingui } from "@lingui/react/macro";
import { Sheet, SheetContent, SheetHeader, SheetTitle, Spinner } from "@rakazo/ui-web";
import { Hand, Pause } from "lucide-react";
import type { CSSProperties } from "react";
import { Suspense, useState } from "react";
import { useNavigate } from "react-router-dom";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { useEventListener } from "../../lib/use-event-listener";
import { useBotGoalSummary } from "./focus-state";
import { useGoalCopy } from "./goal-copy";

const BotGoalList = lazyComponent(() => import("./FocusPage").then((module) => module.BotGoalList));

/** How the roster draws the tile the badge sits on, so it lands on the avatar's corner. */
export type RosterTileLayout = {
  /** Avatar centred in the tile (the mini rails and tiles) or at the row's start (the list). */
  centred: boolean;
  avatarSize: number;
  /** The tile's top padding, for a centred avatar. */
  paddingTop: number;
};

const MARK = 14;
const OVERHANG = 2;
/** The mini rails' avatar size (phone "Minimize bots" rail and the 768 px+ mini rail). */
const MINI_AVATAR = 40;

/**
 * The mini rails are the only centred layout with a 40 px avatar (tiles use 56 px), so the slot's
 * existing layout values say it without a new field on the upstream hook line.
 */
export function isMiniLayout({ centred, avatarSize }: RosterTileLayout): boolean {
  return centred && avatarSize === MINI_AVATAR;
}

/** The avatar's leading-bottom corner. The trailing corners keep the error and unread dots. */
function cornerStyle({ centred, avatarSize, paddingTop }: RosterTileLayout): CSSProperties {
  return centred
    ? {
        insetInlineStart: `calc(50% - ${avatarSize / 2 + OVERHANG}px)`,
        top: paddingTop + avatarSize - MARK + OVERHANG,
      }
    : {
        insetInlineStart: 10 - OVERHANG,
        top: `calc(50% + ${avatarSize / 2 - MARK + OVERHANG}px)`,
      };
}

function useDesktopWidth(): boolean {
  const [query] = useState(() => window.matchMedia("(min-width: 768px)"));
  const [desktop, setDesktop] = useState(query.matches);
  useEventListener(query, "change", (event) => setDesktop(event.matches));
  return desktop;
}

/**
 * A bot's worst goal status on its avatar, only when it is Needs you or Stalled (D9). In the list
 * and tiles it is its own control beside the tile's button: on a phone it opens the bot's goals in
 * a sheet, and on a desktop it opens the Focus board on that bot. In the mini rails it is a mark
 * only (Nat, 5 Dec 2026): a tap anywhere on the tile opens the chat, and goals stay on the Focus
 * board.
 */
export function GoalBadge({ botId, layout }: { botId: string; layout: RosterTileLayout }) {
  const { t } = useLingui();
  const copy = useGoalCopy();
  const summary = useBotGoalSummary(botId);
  const desktop = useDesktopWidth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const worst = summary?.worst;
  if (!summary || (worst !== "needs_you" && worst !== "stalled")) return null;
  const label = copy.badge(worst, summary.counts[worst]);
  const Icon = worst === "needs_you" ? Hand : Pause;
  const colour =
    worst === "needs_you" ? "bg-warning text-background" : "bg-muted-foreground text-background";
  const icon = (
    <Icon className="size-2.5" strokeWidth={2.5} fill="currentColor" aria-hidden="true" />
  );
  if (isMiniLayout(layout)) {
    return (
      <span
        aria-hidden="true"
        data-goal-badge={worst}
        data-goal-badge-bot={botId}
        data-goal-badge-mark=""
        style={cornerStyle(layout)}
        className={`pointer-events-none absolute z-10 flex size-3.5 items-center justify-center rounded-full ring-2 ring-sidebar ${colour}`}
      >
        {icon}
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        data-goal-badge={worst}
        data-goal-badge-bot={botId}
        aria-label={label}
        title={label}
        style={cornerStyle(layout)}
        onClick={() => (desktop ? navigate(`/app/focus?bot=${botId}`) : setOpen(true))}
        className={`absolute z-10 flex size-3.5 items-center justify-center rounded-full ring-2 ring-sidebar before:absolute before:-inset-[5px] before:content-[''] focus-visible:outline-none focus-visible:ring-ring ${colour}`}
      >
        {icon}
      </button>
      {open ? (
        <Sheet open onOpenChange={setOpen}>
          <SheetContent side="bottom" className="max-h-[80vh] overflow-auto pb-4">
            <SheetHeader>
              <SheetTitle>{t`Goals`}</SheetTitle>
            </SheetHeader>
            <div className="px-4">
              <Suspense fallback={<Spinner />}>
                <BotGoalList botId={botId} />
              </Suspense>
            </div>
          </SheetContent>
        </Sheet>
      ) : null}
    </>
  );
}
