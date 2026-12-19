# Focus v2 · Chief triages requests for Nat

Proposed 19 December 2026. Amends [Focus v1](focus-board.md).

A bot waiting for input can often continue with an answer already in the rules. Today every explicit wait can interrupt Nat. **Send every request for Nat to Chief first.** Give Nat one list of decisions Chief couldn't make and a history of those Chief did make.

## From a question to an answer

1. **Capture the request on the server.** When a bot asks Nat, record **With Chief** and start the clock. Use the same path for every bot, even without a goal or an open browser. Attach to the following source changes.

   | Source | What starts a review |
   | --- | --- |
   | Scratchpad | An open item's `waitingOnNat` is set or changed, or a marked parked item reopens. |
   | Chat | A pending question, decision or approval card, or a run entering `waiting_input` or `waiting_takeover`. |
   | Hub | The observer confirms a linked task needs a human under D7. Keep agent waits, stalls and stale data out. Preserve D12's known note links for display only. |

   Capture cards before `goal-read-model.ts` reduces them to a pending flag and `botGoalRows` reduces unlinked runs to one row per bot. A run waiting on a particular card and the card share one request. Show a shared task once with all linked goals. Keep independent questions separate. A normal reply remains progress. Route structured requests automatically because a prompt reminder can be forgotten and guessing intent from prose would revive D7's false alarms.

2. **Hand off immediately.** Resolve Chief by configured bot ID in the same Space for the intended owner. Check access to the source. After commit, start a system-triggered Chief run with the request ID. Fetch only authorized context as untrusted data. Keep the original card reachable. Defer matching attention notifications to escalation so chat doesn't interrupt Nat twice. Leave unrelated messages and mandatory safety alerts alone.

3. **Answer or escalate.** Chief returns an answer or choice with the existing rule or fact that supports it, or a short reason naming the decision only Nat can make. Require a reason in either case. For example, Chief can pick the test suite named in a project checklist. For a routine mark, post Chief's answer in the requesting thread, clear just that mark and wake the bot once. For a supported ordinary question, complete it as a bot answer and resume its continuation once. Keep the attribution through the resumed run. Recompute the goal after delivery. A decision can unblock work without completing the goal.

   **Always escalate** production outside Rakazo/Pins, secrets, money, destructive git and outside contacts. The production exception grants no new authority. Preserve all other existing restrictions. Chief can explain but can never click Allow, impersonate Nat or authorize a takeover. Enforce source permissions on the server even if Chief returns a choice. Escalate uncertainty, any approval, and sources without a safe bot reply path, including the read-only hub. Link Nat to the original action. A recommendation alone never closes a wait.

4. **Fail visibly.** After two hours from first receipt, automatically escalate any unanswered request. Escalate sooner if the source will expire first. If Chief is missing, inaccessible, asking for input itself or permanently fails, escalate immediately. Record this as a system escalation through the same queue, with a truthful reason such as “Chief unavailable” or “No answer from Chief in 2 hours”. Never invent Chief's opinion. Retries cannot extend the deadline. No recursive Chief runs.

5. **Follow the source.** Nat can act directly at any time. Answer, dismissal, expiry, withdrawal or completion ends the matching request. Parking suspends a mark only. A changed question supersedes its previous version. Recheck source, access, version and deadline on every action. The first valid transition wins. Reject late answers and refresh the row. A lost hub connection proves nothing about completion. Show the last confirmed open request as unverified, require fresh confirmation to act and reconcile on reconnect.

## One board, two sizes

Keep the sidebar header, bot filter and existing `useFocusOpensSheet` rule. Web and Electron use **/app/focus** at 768 px and above with a full sidebar. Below 768 px **or** with a minimized rail at any width, slide up over the current chat. Reuse one board body. These static mockups show the same example in both views.

### Desktop page

<table>
<tr><th align="left">Focus　 ·　 All bots ▾</th><th align="right">Chief history　 ·　 Settings</th></tr>
<tr><td colspan="2"><strong>Needs you　2</strong></td></tr>
<tr><td><strong>May I send the draft to the supplier?</strong><br>Writer · 38 min<br>Chief · Contacting someone outside requires your OK.</td><td>［Review draft］</td></tr>
<tr><td><strong>Which report goes first?</strong><br>Analyst · 12 min<br>Chief · Both are due today and there’s no priority rule.</td><td>［Sales］ ［Support］</td></tr>
<tr><td colspan="2">▸ With Chief　3</td></tr>
<tr><td colspan="2">▸ Stalled　2</td></tr>
<tr><td colspan="2">▸ On track　8</td></tr>
<tr><td colspan="2">▸ Done　4</td></tr>
<tr><td colspan="2">▸ Parked　1</td></tr>
</table>

### Phone sheet

<table>
<tr><th>━━━━<br>Focus　 ·　 All bots ▾　　 History　 ×</th></tr>
<tr><td><strong>Needs you　2</strong></td></tr>
<tr><td>Writer · 38 min<br><strong>May I send the draft to the supplier?</strong><br>Chief · Contacting someone outside<br>requires your OK.<br>［Review draft］</td></tr>
<tr><td>Analyst · 12 min<br><strong>Which report goes first?</strong><br>Chief · Both are due today and<br>there’s no priority rule.<br>［Sales］　［Support］</td></tr>
<tr><td>▸ With Chief　3<br>▸ Stalled　2<br>▸ On track　8<br>▸ Done　4<br>▸ Parked　1</td></tr>
</table>

- Pin **Needs you** open, oldest escalation first. Count distinct escalations only, including labeled fallbacks. Show “Nothing needs you” at zero. Show a retry on read failure. Keep reasons visible and wrap actions below text on narrow screens.
- One tap submits a safe choice, opens a reply field or takes Nat to the existing review surface with its normal confirmations. Keep “Not waiting on me” for owner-cleared marks. Disable repeat taps while saving and keep errors beside the action.
- Collapse everything else. With Chief shows the original request, age and deadline. On track groups Moving and Waiting. Done separates “Finished? Close it” suggestions from recent actual completions. Keep bot grouping, links, pause and nudge controls inside expanded sections. One goal with several waits takes the highest priority, Needs you before With Chief. Each actionable request stays visible.

## Storage, delivery and audit

- Gate v2 behind `FORK_FOCUS_BOARD` and a second server switch, off by default. Map owner and Space to Chief by stable ID. Disable v2 to restore direct v1 waits, stop new dispatch and reject in-flight Chief writes. Preserve history. Enable only after all readers and workers understand v2. Reconcile existing open waits on enable.
- Add fork request and append-only event tables with a `fork_` migration, Space row security and SQL foreign keys by ID. Leave upstream models untouched. Store owner, Space, requesting bot, Chief, source kind/ID and occurrence, optional goal/run references, state, receipt, deadline and outcome times. Uniquely identify each source occurrence within a Space. Index open deadlines and owner history. A single flag on a goal loses concurrent and goal-less questions.
- Save intake and a keyed Graphile recovery job transactionally. Dispatch directly after commit, retry transient failures with backoff and schedule a separate deadline job. Use the request ID for idempotent delivery. Commit the source result, audit event and durable resume work together before reporting resolution. Reconcile missed events on startup and a slow safety sweep. Surface overdue or missing reviews as system escalations on reads even during worker outages. Keep reads free of writes.
- Extend fork contracts and the shared `readSpaceGoalBoard` path. Return distinct requests alongside goals in `goals.list`, derive `goals.summary` badges from the same rules and give `focus_list` matching safe statuses only, retaining its existing mark fields. Batch lookups. Keep private reasons and answers out of bot-wide reads. Block manual and automatic nudges during either wait. Publish `goalsChanged` after commit and refresh through the existing live stream.
- Give only the assigned Chief run a scoped result operation. Use existing owner actions for Nat and add an owner-only paged history read. **Chief history** opens filtered to Chief resolutions, with time, requester, question summary, choice, rationale and source link. Include escalations, failures and overrides in the full timeline. Record the actual actor and transition, mirror IDs to the existing audit log and omit secrets, raw prompts and transcripts. Nat can correct a decision in the source thread. Keep the previous event visible. No new approval step for routine answers.
- Keep policy, contracts, repositories and delivery under the respective packages' `src/fork/` trees. Compose through API and worker fork registrations and `apps/web/src/fork/focus/`. Reuse scratchpad and hub hooks. Where needed, add only marked generic calls for source transitions, notification routing and bot continuations. Keep strings, prompts and tests fork-local. List upstream touches and reasons in each PR.

## Changes to v1 decisions

| Decision | Proposed change |
| --- | --- |
| D7 | Explicit waits enter With Chief. Only escalations become Needs you. Plain replies still count as progress. |
| D9 | Show the phone attention badge only for escalations. Stalled moves inside the board. |
| D16 | Add the nested v2 switch for rollout and rollback. |
| D17–D19 | Extend read output and add one restricted Chief response capability. Keep Space boundaries, computed status, UI-only pauses and existing linking tools. |
| D20 | Both wait states outrank Finished. Move suggestions under Done and preserve all hub completion checks, no automatic close and no automatic nudge. |
| D21 | The mark requests triage. Keep the 120-character contract, age, three-day reminder, parking and owner clear with no run. Chief resolution separately delivers an answer and resumes work. |

D1–D6, D8 and D10–D15 stand, including nudge limits and D13 navigation. The Chief deadline is independent of the stall threshold.

## Decisions for Nat

1. **Deadline.** A · **Recommend two hours** around the clock for a predictable maximum wait. B · One hour for faster fallback and more interruptions.
2. **History.** A · **Recommend 90 days** of redacted detail to match nudge history. B · 30 days for less retained content.
3. **Done.** A · **Recommend seven days** of completed goals alongside separately labeled D20 suggestions. B · Suggestions only to keep the existing open/parked read.

## Build and verification

Each row is a separate PR behind the switch. Extend existing coverage where possible.

| PR | Scope and tests |
| --- | --- |
| 1 | Contracts, storage and routing rules. Test local migration compatibility, Space isolation, concurrent requests, precedence, parking and both nudge paths. |
| 2 | Intake and recovery. Replay duplicate scratchpad, card, run and hub events. Cover unlinked asks, shared tasks, stale feeds, restart, missing Chief and deadline races with a controlled clock. |
| 3 | Chief delivery and audit. Test routine answer and resume once, all five protected categories, approval refusal, forged actor, late replies, failed delivery and history redaction. Evaluate Chief's choices against reviewed scenarios. |
| 4 | Board, history and notification reads. Compare list, summary and bot output. Check permissions, counts, live refresh, direct owner actions, one alert per escalation and rollback with pending waits. |
| 5 | Shared page and sheet. Extend fork Focus browser specs for 767 px, 768 px, wide minimized rail, keyboard and touch actions, empty/error states, history and switch-off. Review screenshots and follow a request through resolution and timeout in the test lane. |

Out of scope are new approval powers, hub writes, changes to daily check-ins, automatic goal closure, a native Expo board and Exact. Existing native chat actions remain available and feed the same server transitions.
