import { useLingui } from "@lingui/react/macro";
import { ContextMenuItem } from "@rakazo/ui-web";
import { Target } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useFocusOpensSheet } from "./focus-media";
import { focusBoardPath, openFocusSheet } from "./focus-sheet";
import { useBotGoalSummary, useGoalsSummary } from "./focus-state";
import { useGoalCopy } from "./goal-copy";

/**
 * "Goals" in a bot's chat menu (right-click, or press-and-hold on touch), in every roster layout
 * (Nat, 5 Dec 2026). Since the mini rail's badge is a mark only, this keeps each bot's goals
 * reachable from the bot itself. It follows `useFocusOpensSheet()`: the Focus sheet on that bot
 * below 768 px or with the minimized rail, else `/app/focus?bot=<id>`. Absent with the switch off.
 */
export function BotGoalsMenuItem({ botId, onClose }: { botId: string; onClose: () => void }) {
  const { t } = useLingui();
  const copy = useGoalCopy();
  const navigate = useNavigate();
  const opensSheet = useFocusOpensSheet();
  const { enabled } = useGoalsSummary();
  const summary = useBotGoalSummary(botId);
  if (!enabled) return null;
  const worst = summary?.worst;
  const urgent = worst === "needs_you" || worst === "stalled" ? worst : null;
  return (
    <ContextMenuItem
      data-fork-goals-menu-item={botId}
      onClick={() => {
        onClose();
        // No sheet host is mounted where the shell's header is not (search on a phone, say).
        if (!opensSheet || !openFocusSheet(botId)) navigate(focusBoardPath(botId));
      }}
    >
      <Target />
      {t`Goals`}
      {/* Like the badge (D9): only Needs you and Stalled, with how many. */}
      {urgent && summary ? (
        <span
          data-fork-goals-menu-status={urgent}
          className={`ms-auto flex items-center gap-1.5 text-label ${urgent === "needs_you" ? "text-warning" : "text-muted-foreground"}`}
        >
          {copy.status[urgent]}
          <span className="rounded-full bg-muted px-1.5 text-muted-foreground tabular-nums">
            {summary.counts[urgent]}
          </span>
        </span>
      ) : null}
    </ContextMenuItem>
  );
}
