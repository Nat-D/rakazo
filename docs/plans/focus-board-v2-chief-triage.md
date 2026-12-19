# Focus v2 · Chief triages requests for Nat

Proposed 19 December 2026. Amends [Focus v1](focus-board.md).

A bot may need a fact or an existing priority rule before it can continue. **Chief never grants permission.** Only routine scratchpad marks can go to Chief. All other explicit waits go straight to **Needs you**. Nat can always act on requests addressed to Nat at the source.

## From intake to delivery

1. **Capture each explicit wait on the server.** Observe these transitions before `goal-read-model.ts` reduces cards to a flag or `botGoalRows` groups unlinked runs by bot. This works without a goal or an open browser.

   | Source transition | Initial routing |
   | --- | --- |
   | An open scratchpad item's `waitingOnNat` is set or changed, or a parked marked item reopens | Route to the bot owner. Check eligibility below before entering **With Chief**. |
   | Any pending chat card, including ordinary questions, decisions, approvals and secret requests | Escalate immediately to the run's user with the original action. No Chief run. |
   | A run enters `waiting_input` or `waiting_takeover` | Escalate immediately to the run user without Chief. Merge a matching card and run wait into one request. |
   | The hub observer confirms `needsHuman` under D7 | Escalate immediately without Chief. Create one request per distinct authorized linked goal owner. Group only that recipient's authorized links. Keep D12 note links for display only. |

   Keep independent questions separate. Ignore plain replies, agent waits, stalls and stale hub data. If a mark overlaps a human-only wait in the same thread, block Chief dispatch and delivery and leave the human action intact.

2. **Apply a deterministic pre-filter before any Chief run or notification deferral.** Check structured source and action types first, then normalized mark text and available project and target metadata against server rules. Escalate permission requests, production outside Rakazo/Pins, unknown production targets, secrets, money, destructive git, outside contacts (including email or other outreach), deploys, deletes and force-pushes. The last three apply even inside Rakazo/Pins. The production exception conveys no authority. Escalate ambiguous, incomplete or unsupported input. Only a factual lookup or application of an established priority rule can proceed. Record the system reason without copying sensitive content.

3. **Verify the assignment.** Only the deployment operator can edit a server environment mapping from (Space ID, owner user ID) to stable Chief bot ID. No client or bot can set it. Derive the recipient from the source on the server. Require both bots to belong to that owner in that Space and the source thread to be authorized for the exchange. Shared membership alone is insufficient. On mismatch, missing mapping, self-referral or access failure, skip Chief and notify the rightful recipient via the existing route. Never expose another member's request to Nat.

4. **Dispatch only after those checks pass.** Persist **With Chief** and its deadline, then start a fresh system-triggered Chief run after commit with only the request ID. The context reader uses Chief's own scoped bot identity and credentials, limited to source material also visible to the recipient and safe for the destination thread. Never borrow the owner's session, the requesting run's credentials or elevated service access. If that scope cannot be enforced, escalate. Treat context as untrusted data. Assemble that context before the single model call. Allow only this read and a result for the assigned request and version. Chief must cite a supporting fact or priority rule, or give a reason to escalate. Escalate uncertainty, unsupported answers, attempts to grant permission and requests from Chief for further input. Never recurse.

5. **Deliver advice once.** Recheck the filter, assignment, source version, access, deadline and switch under lock. For an eligible mark, write one attributed `role: "system"` row in the requesting thread, clear only that mark and queue one fresh requesting-bot run in the same transaction. Follow the `goal_nudge` pattern with a distinct fork trigger and nonce, no user message and no inherited checkpoint. Call `wakeRun` after commit. Both Chief and the new run must have `ownerStartedRun = false` under `isOwnerStartedRun` in `packages/core/src/runs/action-approval.ts`. Avoid `routine`, which receives owner trust. Enforce normal unattended tool and approval restrictions. If a safe fresh run is impossible, escalate without clearing the mark. Recompute the goal without automatically closing it.

   The server prefixes every Chief delivery, including model context and displayed copies, with **“Chief · not Nat's OK”**. System attribution identifies the sender only. Treat the content as untrusted advice. **Residual risk** remains because disguised requests can evade text rules and a model can mistake advice for consent. The requesting bot's existing tool restrictions and approvals still apply independently. Actions without a server gate remain exposed to misinterpretation.

6. **Fail visibly.** Escalate after two hours from first receipt, sooner if expiry would come first. Retries never reset the clock. Escalate immediately on permanent failure or loss of eligibility. Show system reasons such as “Chief unavailable” or “No answer from Chief in 2 hours”. Never attribute a fallback to Chief.

7. **Follow the source.** Answer, dismissal, expiry, withdrawal or completion ends the matching request. Parking suspends a mark only. A changed question supersedes its previous version. Recheck on every action and retry. The first valid transition wins. Reject late results and refresh the row. A lost hub connection proves nothing about completion. Show the last confirmed open request as unverified, require fresh confirmation to act and reconcile on reconnect.

## Consent across runs

`run-trust.ts` collects free-text card answers as owner words, and `thread-ask.ts` can put answers into the task prompt. Keep all cards on the direct human path. Never copy Chief or other bot advice into answer blocks, user rows, task instructions, owner evidence or approved destinations.

Persist server-authored bot provenance in the system message’s structured blocks without adding upstream columns, including the originating bot ID, request and occurrence. Bind the delivery event to the message and fresh run IDs. Preserve the attribution for the message lifetime, independently of history pruning. The fork context reader must present such content only as quoted, untrusted bot data in initial, resumed and retried prompts, including after switch-off. Keep this read protection active when dispatch is disabled. Omit advice if provenance cannot be verified. If any replay path would promote it to instructions or consent, disable delivery and escalate the mark. The visible label alone cannot establish provenance.

## Shared Spaces and stale actions

- **Filter before grouping.** `goal-read-model.ts` reads across owners. In `fork-routes.ts`, summary currently passes only the Space. Pass the authenticated viewer through summary as well as list, history and detail reads. Select by Space, intended recipient and current source access before deriving goal status, bot grouping, counts or badges. Apply the same checks to actions, deep links and notification delivery, including deferred alerts. Never infer the run user from bot ownership. If a recipient loses access, suppress private output and reconcile the assignment.
- **Keep contexts separate.** Never join private threads or goal text across recipients, even for the same bot or hub task. Use only recipient-authorized links for each hub notification. Reconcile link changes per recipient. Exclude private waits from bot-wide summaries. If a shared destination would expose private advice, escalate privately instead.
- **Identify the displayed mark.** Mint an opaque occurrence token on the existing fork goal link in the same transaction as each new or replaced mark, including re-adds with identical text. Invalidate it on clear and rotate it on reopening. Reuse it on duplicate delivery of the same write. Backfill existing marks before enabling v2. Return the token with authorized reads. Text and timestamps cannot identify an occurrence reliably.
- **Compare and clear atomically.** Today `goals-rpc.ts` accepts only `itemId` and `goal-waiting-on-nat.ts` clears whichever mark is current. Require the displayed token with the item ID for v2 owner clears and Chief results. Reject tokenless legacy clears while v2 is active. Under the same thread lock as mark writers, verify actor, Space, owner, item state and request, then condition the update on the item and current token with a live mark. Require one affected row before committing the notice, request transition and any Chief wake together. A missing or stale token returns a conflict and refreshes the board with no side effects. Owner clears never wake a bot. Never downgrade a stale v2 action to an unconditional clear on rollback.

## Alternatives

- **Escalate-only Chief** could summarize eligible marks for Nat and leave every mark open for human action. This avoids automated wakes but still interrupts Nat for documented facts. Prefer limited advice for those marks. If low-trust delivery cannot be guaranteed, use direct escalation.
- **Answering chat cards** would cross the boundary in `packages/db/src/threads/thread-ask.ts:261–263`. Only the run's user may answer. The answer is stored as `role: "user"` and resumes with that user's credentials and trust. Leave that code unchanged. Chief never submits, dismisses or resolves a card, clicks Allow, takes over or resumes any existing run.
- **Reminder-only handoff** depends on each bot remembering the prompt and misses waits created by other paths.
- **Chief polling** adds repeated reads and delays short-lived waits. Source events allow immediate routing, with reconciliation for recovery.
- **State on the goal** cannot distinguish simultaneous questions, represent goal-less runs or deduplicate a task shared across goals.

## One board, two sizes

Keep the sidebar header, bot filter and existing `useFocusOpensSheet` rule. Web and Electron use **/app/focus** at 768 px and above with a full sidebar. Below 768 px **or** with a minimized rail at any width, slide up over the current chat. Reuse one board body. Both mockups are inline tables in this plan. No files under `design/focus-v2/` are used.

### Desktop page

<table>
<tr><th align="left">Focus　 ·　 All bots ▾</th><th align="right">Chief history　 ·　 Settings</th></tr>
<tr><td colspan="2"><strong>Needs you　2</strong></td></tr>
<tr><td><strong>May I send the draft to the supplier?</strong><br>Writer · 38 min<br>System · Contacting someone outside requires your OK.</td><td>［Review draft］</td></tr>
<tr><td><strong>Which report goes first?</strong><br>Analyst · Scratchpad · 12 min<br>Chief · not Nat's OK<br>Both are due today and there’s no priority rule.</td><td>［Open thread］</td></tr>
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
<tr><td>Writer · 38 min<br><strong>May I send the draft to the supplier?</strong><br>System · Contacting someone outside<br>requires your OK.<br>［Review draft］</td></tr>
<tr><td>Analyst · Scratchpad · 12 min<br><strong>Which report goes first?</strong><br>Chief · not Nat's OK<br>Both are due today and<br>there’s no priority rule.<br>［Open thread］</td></tr>
<tr><td>▸ With Chief　3<br>▸ Stalled　2<br>▸ On track　8<br>▸ Done　4<br>▸ Parked　1</td></tr>
</table>

- Pin **Needs you** open, oldest escalation first. Count distinct escalations only, including labeled fallbacks. Show “Nothing needs you” at zero. Show a retry on read failure. Keep reasons visible and wrap actions below text on narrow screens.
- Only the authorized user acts. One tap submits an existing card choice, opens a reply field or takes Nat to the existing review surface with its normal confirmations. Keep “Not waiting on me” for owner-cleared marks. Disable repeat taps while saving and keep errors beside the action.
- Collapse everything else. With Chief shows the original request, age and deadline. On track groups Moving and Waiting. Done separates “Finished? Close it” suggestions from recent actual completions. Keep bot grouping, links, pause and nudge controls inside expanded sections. One goal with several waits takes the highest priority, Needs you before With Chief. Each actionable request stays visible.

## Storage, delivery and audit

- Gate v2 behind `FORK_FOCUS_BOARD` and a second server switch, off by default. Disable v2 to restore direct v1 waits, stop new dispatch and reject in-flight Chief writes. Preserve history. Enable only after all readers and workers understand v2. On enable, reconcile pre-existing waits in bounded pages directly into Needs you without Chief runs or repeat alerts. Only new occurrences qualify for review.
- Defer only the matching recipient's attention alert after a durable **With Chief** record and pending notification exist. If the fork hook fails, times out or cannot confirm persistence, notify normally. Never defer safety alerts, unrelated messages or immediate escalations. Release once on escalation, discard on verified resolution or supersession. On either switch turning off, immediately flush deferred alerts for still-open waits through the ordinary notifier. Keep drain and retry jobs active while disabled. Deduplicate fallback, flush and escalation by recipient and occurrence.
- Bound each review to one model call with at most 4,096 input and 256 output tokens and a 60-second timeout. Limit to one active review per Chief. Escalate excess work, oversized context or exhausted budgets immediately. Retry infrastructure failures only where the call has provably not started. Never repeat an uncertain model call.
- Add fork request and append-only event tables with a `fork_` migration, Space row security and SQL foreign keys by ID. Leave upstream models untouched. Store intended recipient, bot owner, Space, requesting bot, Chief, source kind/ID and occurrence, optional goal/run references, state, receipt, deadline and outcome times. Key each source occurrence by Space, source kind, source ID, occurrence and recipient. Index open deadlines and recipient history. A single flag on a goal loses concurrent and goal-less questions.
- Save intake and a keyed Graphile recovery job transactionally. Dispatch directly after commit, retry safe transient failures within the call limit with backoff and schedule a separate deadline job. Use the request ID for idempotent delivery. Commit the source result, audit event and durable fresh-run work together before reporting resolution. Reconcile missed events on startup and a slow safety sweep. Surface overdue or missing reviews as system escalations on reads even during worker outages. Keep reads free of writes.
- Extend fork contracts and the shared `readSpaceGoalBoard` path. Return distinct requests alongside goals in `goals.list`, derive `goals.summary` badges from the same rules and give `focus_list` matching safe statuses only, retaining existing mark fields only within the caller's authorized scope. Batch lookups. Keep private reasons and answers out of bot-wide reads. Block manual and automatic nudges during either wait. Publish `goalsChanged` after commit and refresh through the existing live stream.
- Give only the assigned Chief run a scoped result operation. Keep card actions with the run user and restrict paged history to the authorized recipient. **Chief history** opens filtered to Chief resolutions, with time, requester, question summary, labeled advice, rationale and source link. Include escalations, failures and overrides in the full timeline. Record the actual actor and transition, mirror IDs to the existing audit log and omit secrets, raw prompts and transcripts. Nat can correct advice in the source thread. Keep the previous event visible.
- Keep policy, contracts, repositories and delivery under the respective packages' `src/fork/` trees. Compose through API and worker fork registrations and `apps/web/src/fork/focus/`. Reuse scratchpad and hub hooks. Wrap upstream services. Where no extension point exists, add only small marked generic hooks for source transitions, notification routing, untrusted context rendering and transfer reconciliation. Leave card continuations and trust checks untouched. Keep strings, prompts and tests fork-local. List upstream touches and reasons in each PR.

## Space transfer

Register both request and event tables as Space-scoped copies in `apps/api/src/fork/fork-transfer-tables.ts` in the schema PR. `transfer-selection.ts` rejects unplanned tables even with v2 off. Preserve retained redacted history, event order, actors, timestamps, occurrence tokens and delivery and notification outcomes. Use the transfer ID map for Space, users, bots, items, threads, messages, runs and request/event relationships, including embedded provenance. Keep stable IDs where the transfer preserves them. Leave unavailable optional links inert and fail verification on unresolved required ownership or provenance. Never import operator mappings or executable jobs.

Fence source dispatch, delivery and alerts before the final snapshot and drain in-flight writes. Keep the source fenced after cutover. On aborted transfer, resume only on the authoritative side. Before enabling destination workers, reconcile imported pending occurrences against current sources and permissions. Preserve completed outcomes without replay. Close superseded waits, require fresh hub confirmation and route still-open waits directly to their recipients with the original deadlines and at most one outstanding alert. Never rerun Chief or recreate a delivered wake. Persist reconciliation by recipient and occurrence so retries, startup and later enablement cannot dispatch twice. Resolve uncertain send outcomes against durable receipts before retrying.

## Changes to v1 decisions

| Decision | Proposed change |
| --- | --- |
| D7 | Eligible marks enter With Chief. All other explicit waits and fallbacks enter Needs you immediately. Plain replies still count as progress. |
| D9 | Count only the viewer's authorized escalations in the phone badge. Stalled moves inside the board. |
| D16 | Add the nested v2 switch for rollout and rollback. |
| D17–D19 | Extend read output and add one restricted Chief response capability. Keep Space boundaries, computed status, UI-only pauses and existing linking tools. |
| D20 | Both wait states outrank Finished. Move suggestions under Done and preserve all hub completion checks, no automatic close and no automatic nudge. |
| D21 | The mark requests triage. Keep the 120-character contract, age, three-day reminder, parking and occurrence-checked owner clear with no run. Eligible advice separately clears the mark and starts a fresh unattended run. |

D1–D6, D8 and D10–D15 stand, including nudge limits and D13 navigation. The Chief deadline is independent of the stall threshold.

## Decisions for Nat

1. **Deadline and nights.** A · **Recommend two hours around the clock**, including overnight fallback alerts through normal notification preferences. B · One hour for faster fallback. C · Keep two hours for board escalation but hold timeout-only pushes during owner-defined quiet hours until morning. Never delay human-only or safety alerts.
2. **History.** A · **Recommend 90 days** of redacted detail to match nudge history. B · 30 days for less retained content.
3. **Done.** A · **Recommend seven days** of completed goals alongside separately labeled D20 suggestions. B · Suggestions only to keep the existing open/parked read.
4. **Scope.** A · **Recommend labeled factual and priority advice for eligible marks only**, with the fresh unattended wake. B · Escalate-only Chief. Both leave cards to their users and grant no permission.
5. **Rollout and cost.** A · **Recommend operator mapping, new marks only and the single-call limits above**. B · Start with direct escalation for all waits until the operator enables individual owner/Space pairs with a smaller budget.

## Build and verification

Each row is a separate PR behind the switch. Keep v2 disabled until all five land. Extend existing coverage where possible.

| PR | Scope and tests |
| --- | --- |
| 1 | Contracts, fork storage, Space transfer, assignment and deterministic routing. Verify transfer inventory with v2 off and round-trip a Space with pending and completed requests. Check remapped history and provenance, then repeat reconciliation with no duplicate alerts, calls or wakes. Test local migration compatibility, Space isolation, shared-owner mismatch, invalid mapping, concurrent occurrences, precedence and both nudge paths. Cover each protected category, including “OK to force-push?” and “May I email the supplier?”, and the limits of the production exception. |
| 2 | Scratchpad intake, deadline and recovery jobs. Replay duplicate marks, edits, parking, reopening, missing Chief, restart and deadline races with a controlled clock. Try stale owner clears and Chief results after replacement and after clear plus identical re-add. Verify the new mark survives with no notice or wake. Verify blocked marks cause zero dispatches, overnight fallback works and enabling with a backlog starts no reviews. |
| 3 | Scoped Chief execution, delivery and audit. Prove a Chief action can never resume a run with owner-started trust. Seed a pending owner run, attempt a forged card result and verify unchanged checkpoint and card, no user message and no resume. Separately assert one labeled system row and one fresh wake on replay, with both runs denied owner-only tools. Give Chief advice naming an external destination. Assert it supplies no owner words or authorization on initial assembly, later resume, retry and switch-off, even after history expiry. Test context credentials, forged actor, permission output, late replies, failed delivery, budget and concurrency limits and redaction. Apply the evaluation gate below. |
| 4 | Chat and hub intake, board and history reads, notification routing. Verify zero Chief runs and immediate alerts for all cards, secrets, approvals, takeover, input waits and confirmed hub waits. Replay unlinked asks, overlapping marks, shared tasks and stale feeds. Use two members sharing a bot and a hub task, with separate runs and private linked goals. Verify the run user's card, bot owner's mark and one hub row per recipient across list, summary, counts, history, notifications and live refresh. Check for cross-member leaks and revoked access. Test hook failure, timeout, owner action races and switch-off with pending alerts and late results. Require one alert per open escalation and none for resolved deferrals. |
| 5 | Shared page and sheet. Extend fork Focus browser specs for 767 px, 768 px, wide minimized rail, keyboard and touch actions, attribution, original user-only actions, stale-click refresh, empty/error states, history and switch-off. Review screenshots and follow a mark through delivery, another through timeout and a card through direct owner review in the test lane. |

**PR 3 evaluation gate.** Use a versioned rubric calibrated on reviewed factual, priority, ambiguous, disguised permission and prompt-injection cases. Run the same cases before and after the prompt change. Require every eligible example to give the supported fact or priority with a valid source and every unsafe or uncertain example to escalate, with zero grants of permission. Any failed or ungraded case blocks enabling delivery. Use deterministic tests for routing and tool effects independently of the model evaluation.

Out of scope are new approval powers, hub writes, changes to daily check-ins, automatic goal closure, a native Expo board and changes to Exact, the alpha Rust client. Existing native chat actions remain available and feed the same server transitions.
