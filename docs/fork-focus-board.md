# Focus board settings (fork)

The Focus board (`docs/plans/focus-board.md`) is a fork feature of `Nat-D/rakazo`. It is off unless
the server's environment turns it on. Values live in the server's `.env` only, never in the
repository. This page lists names only.

| Variable                      | Needed for        | Notes                                                                                                   |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------- |
| `FORK_FOCUS_BOARD`            | the whole feature | `on` turns it on. Anything else, or unset, keeps upstream behaviour. Not a secret.                      |
| `HUB_OBSERVER_URL`            | hub status        | The hub's observer origin (scheme, host and port, no path), reached over the tailnet.                   |
| `HUB_OBSERVER_TOKEN`          | hub status        | A read-only observer token from the hub (it starts with `hubobs_`; any other token is refused). Secret. |
| `HUB_OBSERVER_WEBHOOK_SECRET` | hub pushes        | The hub's push signing secret, at least 32 characters. Secret. Without it, Rakazo only polls.           |

- Hub status needs `FORK_FOCUS_BOARD=on` and both `HUB_OBSERVER_URL` and `HUB_OBSERVER_TOKEN`. Without
  them, hub chips on the board say "unknown".
- With all three hub variables set, the hub pushes to `POST /api/v1/integrations/hub/events` on the
  API's own listener (`API_PORT`, 3100), over the tailnet through the web server's `/api` proxy. The public inbound listener never serves that path, and no
  public ingress is needed.
- A misconfigured value is logged by its variable name, never its value, and that part stays off.
- Changes take effect when the service restarts.

## Nudges

Nudges need only `FORK_FOCUS_BOARD=on`; they add no variable. Each person turns auto-nudge on from
the Focus board header (it starts off), where they also pause it and set the stall threshold
(30 minutes to 24 hours, 2 hours by default). A bot's own pause is in its group's menu on the board,
and a goal's in its row. The Nudge button on a row works even while auto-nudge is off or paused.
These controls show only to the bot's owner, since the nudge run is theirs.

- A nudge is a system row in the bot's chat plus a run with the `goal_nudge` trigger. It is never a
  message from a person, it names the goal by item id only, and it grants no approval.
- Limits: 3 automatic nudges per goal without progress (spaced at the threshold, twice it, then
  four times it), 1 per bot per 30 minutes, 20 per person per day. Two failed nudge runs in a row
  stop a bot's automatic nudges for a day. After the third, the goal shows "Gave up nudging" and gets
  no automatic nudge until it makes progress, the owner writes in the chat, or someone nudges it by
  hand, however long that takes.
- Parked goals, goals whose hub task waits on a person or will start by itself, and bots with a run
  in progress or a question waiting are never nudged.
- Nudge history is kept 90 days. Each sent nudge is also in the audit log as `goal.nudge`.

## Waiting on Nat (D21)

With `FORK_FOCUS_BOARD=on`, `scratchpad_add` and `scratchpad_update` take an optional `waitingOnNat`
reason (at most 120 characters): a bot sets it when an open item cannot move until Nat decides, and
clears it with an empty string. The goal then shows Needs you with the reason and how long it has
waited, counts toward the Needs you total and the bot's badge, and is never nudged. After 3 days the
reason is muted with "Check this is still true"; it never turns Stalled by itself. The bot's owner
can press "Not waiting on me" on the row: it clears the mark and posts a system row in the bot's
chat that quotes the reason, without starting a run, and is in the audit log as
`goal.waiting_on_nat_cleared`. A parked item keeps its mark but stays Parked. `focus_list` reports
the mark (reason and since) on each goal that has one.

## Bot read tool

With `FORK_FOCUS_BOARD=on`, bots get one read-only tool, `focus_list`, that lists the goals of every
bot in their own Space, worst first, as the board shows them (optionally one bot's, with `botId`).
It returns titles, statuses, reasons and links only: never notes, nudge history or pause state, and
never another Space. Bots reach it through `find_tool`. Its result counts as outside text, so the
run treats it as data. It has no write counterpart: nudging and pausing stay in the app. With the
switch off the tool does not exist.
