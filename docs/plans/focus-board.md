# Plan: a Focus board of bot goals, with hub status and auto-nudge (fork only)

Status: revision 1, proposed, for review as a plan. This document changes no code. Nat asked for this
on 5 Dec 2026. The change is for the fork `Nat-D/rakazo` only. Nothing is offered upstream, and
nothing here is live until Nat deploys it.

## Problem

Nat's bots work on goals. A goal comes from chat or from a Connext Office task, and the bot then files
several Claude Session Hub sessions (hub tasks `T-xxxx`) until the goal is done. Sometimes a bot stops
halfway, because nothing pings it to continue: its run ended, no follow-up is scheduled, and no hub
event or reply is coming. Today Nat finds out only by opening each chat.

He wants to see, at a glance:

- which goals his bots are driving;
- whether each one is still moving, and how long since it last moved;
- which ones need him.

He also wants Rakazo to nudge a stalled bot by itself, and to be able to pause that.

### Design agreed with Nat so far

- **The unit is a goal, not a hub session.** Goals are each bot's Rakazo scratchpad items whose status
  is `open` or `parked`.
- **Four statuses**, with the time since last progress:
  - **Moving:** a linked hub session is running, or the bot is in a run on this goal.
  - **Needs you:** a linked session, or the bot, is waiting on Nat.
  - **Waiting:** nothing is running, but something will wake the bot. That can be a scheduled routine
    or follow-up, a queued hub task that will start by itself, or an awaited reply.
  - **Stalled:** the goal is open, nothing is running, and nothing will wake the bot.
- **Desktop:** a Focus board opened from the sidebar, with one row per goal, worst first.
- **Phone:** a badge on each bot's tile showing its worst status. Tapping it lists that bot's goals. The
  phone rail (`apps/web/src/pages/shell/sidebar/phone-rail.tsx`) and the unread dot keep working.
- **Structured links on scratchpad items:**
  - optional linked hub task ids;
  - an optional Connext Office task id and link.

  Both are optional and are exposed on `scratchpad_add` and `scratchpad_update`. Old items fall back to
  `T-xxxx` read from their notes.
- **Auto-nudge:** after a goal has been Stalled for a set time, Rakazo posts a "continue this goal"
  message in the bot's own chat. It has:
  - a global pause, a per-goal pause, and a per-bot pause;
  - a manual Nudge button;
  - rate limits, so a bot that cannot make progress is not nudged in a loop;
  - an audit trail.

### What the code does today (checked on this branch, `fe74a97b6`)

**Scratchpad items, which become the goals**

- **Model.** `ScratchpadItem` (`packages/db/prisma/schema.prisma:1999-2016`, table `scratchpad_items`)
  has `title`, `status` (a plain string: `open`, `parked` or `done`), `notes`, `userId`, `botId`,
  `spaceId` and timestamps. Indexes: `[spaceId, botId, status]`, `[spaceId, botId, updatedAt]`,
  `[botId, status, updatedAt, id]`.
  - There are no link fields. Nothing in the repo mentions Connext.
  - It has row-level security already: it is in `ROW_SECURITY_MODELS`
    (`packages/db/src/database/row-security.ts:178`), and its policies come from
    `migrations/20261022120000_row_level_security_tenant_tables/migration.sql:20-46`.
- **Contracts.**
  - `packages/contracts/src/bots/scratchpad.ts:4-25`: status enum, item schema, create input. Title is at
    most 200 characters and notes at most 4,000, enforced in code only.
  - `packages/contracts/src/bots/bots-rpc.ts:192-214`: `scratchpad.{list,create,update,remove}`. The
    update input is inline at 203-212.
- **Bot tools.**
  - Schemas are in `packages/adapters/src/tools/builtin-work.tool-definition.ts`: `scratchpad_list` 173,
    `scratchpad_add` 187, `scratchpad_update` 213, `scratchpad_complete` 231, `scratchpad_remove` 242.
  - Handlers: `packages/adapters/src/tasks/scratchpad-tools.ts` (`addScratchpadItemFromTool` 70,
    `updateScratchpadItemFromTool` 115). Dispatch: `packages/adapters/src/runs/tools/run-tools-tasks.ts:88-145`.
- **API and UI.**
  - API handlers: `apps/api/src/routes/memory.ts:161-220`.
  - Web "Open work" section: `apps/web/src/pages/space/ScratchpadSection.tsx`, title at 113, notes at
    115-119.
  - The Expo app reads the same RPCs: `apps/mobile/components/bots/bot-context-cards.tsx`.
- **What the bot sees.**
  - Each run gets `<scratchpad_open>`, built by `loadAgentScratchpadContext`
    (`packages/adapters/src/runtime/context/scratchpad-context.ts:18-76`). It includes open items only
    (line 25), at most 40 items and 4 KiB. Each line is `- [status] title — notes (id: …)` (37-39).
  - The task catalog maps items as well (`packages/adapters/src/tasks/task-catalog.ts:48-54`).
- **The existing convention for links is free text.**
  - `FOLLOW_UP_INSTRUCTION` (`packages/adapters/src/runs/assembly/run-instructions.prompt.ts:265-266`)
    tells bots to "record the follow-up's routineId in that item's notes".
  - `strategic-initiative.ts:93-96` and `:224` find that link with `notes: { contains: routine.id }`.
- **Account export and import** carry each item field by field:
  - `packages/db/src/account/account-export.ts:425-439`
  - `packages/contracts/src/account/account-export.ts:211-220`
  - `apps/api/src/account/account-import.ts:814-830`

**Runs and "needs you"**

- **Run statuses.** `Run` is at `schema.prisma:1612-1683`. Its `status` values are defined in
  `packages/contracts/src/ids.ts:19`. `packages/core/src/runs/run-state.ts` groups them:
  - `WORKING_RUN_STATUSES` (queued, leased, running) at line 4;
  - `WAITING_ON_USER_RUN_STATUSES` (waiting_input, waiting_takeover) at line 10.
- **Approvals.** An approval or `ask_user` card pauses the run as `waiting_input` (`pauseRunForInput`,
  `packages/db/src/threads/thread-ask.ts:845`).
- **Per-bot status for the roster.**
  - `activeRunSelection` and `primaryActiveRun` (`packages/db/src/threads/thread-listing.ts:20,30`)
    compute it.
  - `listSpaceBotsForSpaces` returns it (`packages/db/src/bots/bot-repository.ts:239-241`), through
    `spaces.list` and `bootstrap` (`apps/api/src/routes/spaces.ts:87,313`).
  - The web labels "Needs an answer" and "Needs you" come from `compactRosterStatusLabel`
    (`apps/web/src/lib/chat/roster-status.ts:25`).
- **No run is linked to a scratchpad item.** A bot has one chat (`bot.thread`), so a run is tied to a
  bot, not to a goal.

**What can wake a bot later (question 2)**

- **`Routine`** (`schema.prisma:1892-1941`) holds recurring schedules, one-shot follow-ups
  (`crons = ["@once"]`, `ONCE_ROUTINE_CRON`, `packages/core/src/routines/schedule.ts:17`), watches and
  event triggers.
  - Fields: `active`, `nextRunAt` (1925), `endsAt`, `failurePaused`, `webhookEnabled`, `emailSenders`,
    `watch`. Index `[active, nextRunAt]`.
  - Bots create them with `schedule_create` (`builtin-work.tool-definition.ts:342`; implemented in
    `packages/adapters/src/tools/schedule-tools.ts:616`).
  - They fire through a delayed Graphile job `routine.wakeup`
    (`packages/adapter-kit/src/background-jobs.ts:281`, handler
    `packages/adapters/src/runs/wakeups/background-job-handlers.ts:341`).
- **A queued run with a future `wakeAt`** (`schema.prisma:1649`, index `[status, wakeAt]`) is a durable
  retry or wait.
- **Awaited replies:**
  - `message_bot` creates a `bot_message` run in the recipient bot. Its `delegatedFromRunId` points back
    to the sender's run, and its `botOutcomeReturnedAt` stays null until the outcome is returned (raw
    index `runs_bot_outcome_pending_idx`; `markBotOutcomeReturned` at
    `packages/adapters/src/messaging/bot-messages.ts:544`).
  - A `CloudAgent` (`schema.prisma:1724`) that is still running, with `followup` set, wakes the bot when
    it ends.
  - There is no "awaiting an email reply" state. A bot that waits on mail is told to schedule a
    follow-up.
- **The only goal↔wake link is the follow-up routine id written in the item's notes** (see above).
- **Webhook routines.** The hub already pushes signed webhooks to each Lead's Rakazo webhook route
  (`docs/plans/admin-bot-secret-references.md` §1 and §3.3). With an active `webhookEnabled` routine,
  each delivery starts one `webhook` run (`apps/api/src/webhooks/webhook-inbound.ts:249,302`). So a
  Lead with such a routine is woken when the hub reports on its sessions.

**An existing nudge-like sweep**

- `packages/adapters/src/routines/strategic-initiative.ts` runs hourly on the elected reconciler. It
  queues a daily "check-in" run for bots with `dailyCheckIns`:
  - It targets open items untouched for 12 h, and skips items that have a pending follow-up.
  - It also parks items untouched for 14 days (`parkForgottenOpenWork`, 54-104).
  - The check-in run is a `routine` trigger with tools limited to `ask_user` (`:23`, 249-260). So it
    can report but cannot continue the work. This is why goals still stall.
  - Its run creation (`queueStrategicInitiativeRun`, 274-332) is the pattern to copy: lock the thread,
    recheck eligibility, then create a Task and Run with a unique `clientNonce`.

**Posting into a bot's chat and starting a run**

- **`sendUserMessage`** (`packages/db/src/threads/events.ts:435`; input at 204-236):
  - It always writes `role: "user"`, with `trigger` one of `user | follow_up | webhook | messaging`
    (213).
  - `authorUserId` is optional, and `clientNonce` makes the call idempotent.
  - The caller then calls `wakeRun` (`packages/adapters/src/runs/wakeups/wake-run.ts:10`).
- **Steering.** `messageSteersRun` (`packages/core/src/runs/run-state.ts:204-215`) decides whether a
  message steers a busy run or queues behind it.
- **Run triggers** are a plain string column (`schema.prisma:1624`) listed in `RUN_TRIGGERS`
  (`packages/contracts/src/runs/runs.ts:33`).

**Sweeps, jobs, realtime**

- **Jobs.** Graphile Worker is the job queue.
- **Reconciler.** `createJobReconciler` (`packages/adapters/src/runs/wakeups/job-reconciler.ts`) ticks
  every 30 s (`:19`) on the elected leader, in either the API or the worker
  (`apps/api/src/app.ts:596`, `apps/worker/src/index.ts:277`). It runs a `housekeeping` list (165-182)
  that already contains `reconcileStrategicInitiatives`.
- **AGENTS.md rules.**
  - Start work in the process that has it, with Graphile as a durable backup (a keyed job with run-at
    set to the timeout).
  - Sweeps are only a safety net, at 30 s or more.
  - Clients never poll: publish a content-free signal, and the client re-reads.
- **Realtime.**
  - `publishSpaceChange` (`packages/db/src/spaces/space-changes.ts:23`) sends a `SpaceChangeKind`
    (`packages/contracts/src/spaces/space.ts:141-155`).
  - The web maps each kind to query invalidations (`apps/web/src/lib/query/space-changes.ts:31`).
  - Roster changes refetch `spaces.list`, at most once per 10 s.

**Settings and audit**

- **Per-user flags.** Booleans on `User` (`schema.prisma:70-78`) through the `preferences.update` route
  (`apps/api/src/routes/account.ts:257`).
- **Per-bot flags.** Booleans on `Bot`, such as `dailyCheckIns` (`schema.prisma:1341`), listed in the
  `advanced` settings section (`packages/contracts/src/bots/bot-settings-layout.ts:5-23`).
- **Audit.** `AuditEvent` (`schema.prisma:1154-1176`, `recordAuditEvent` at
  `packages/db/src/account/audit-events.ts:79`) takes a free dotted `action` and an actor of type
  `system`. `SecurityEvent` is a closed list of security alerts, so a nudge does not belong there.

**Sidebar (desktop and phone)**

- **Activity is a sidebar mode, not a page** (`sidebar-header.tsx:114-134`). The closest full-page
  model is the Board: `/app/board` (`apps/web/src/App.tsx:463-471`, lazily loaded). It opens from the
  app rail (`app-rail.tsx:106-114`) and from the phone footer menu (`shell-sidebar.tsx:432-440`,
  `sidebar-footer.tsx:235-244`).
- **The roster tile.** In `sidebar-roster.tsx`:
  - The avatar wrapper is at 409. The error dot is bottom-end (413-417), and the unread dot
    (`data-roster-unread-dot`) is top-end (427-432). Both trailing corners are taken.
  - The phone rail and the desktop mini rail both render this tile (`mini` and `railLabels` props, 103).
- **Folder budget.** `sidebar/` has 21 code files, against a cap of 40 (`scripts/checks/folder-size.mjs:9`).

**Migrations (question 3)**

- **Where.** Migrations are in `packages/db/prisma/migrations/`; the latest is
  `20270111000000_routine_failure_paused`.
- **How they run.** `deployMigrations` (`packages/db/src/database/deferred-migrations.ts`) wraps
  `prisma migrate deploy`. A migration whose first line is `-- deferred` waits for the next release.
- **On the live VM.** The VM runs `pnpm dev`, so `scripts/dev.mjs:576-583` runs `db:migrate` under an
  advisory lock before the app starts. Any migration in the checkout is applied when
  `rakazo.service` restarts.
- **The live checkout still tracks upstream `main`.** None of this reaches the VM until Nat moves it to
  the fork.
- **AGENTS.md rule.** Each migration must keep working with the previous release's code.

**The hub (question 1), from what a session can see**

- **The agent MCP.** A Lead reaches the hub through an agent MCP server, `https://<hub>:8443/mcp`, with
  a per-agent token (`<hub-config-dir>/agent-tokens/<agent>`; `admin-bot-secret-references.md` §1).
  Per Nat, its `list_sessions` shows only that agent's own sessions. I could not list that server's
  tools from this session, because it needs an agent token. The Hub Lead should confirm the tool list.
- **The webhooks.** The hub signs webhooks to each Lead with `<agent>.webhook-secret`, in
  standard-webhooks mode (`admin-bot-secret-references.md` decision 6).
- **Every delivery starts an LLM run.** On Rakazo's side, each delivery to `/api/v1/bots/:botId/webhook`
  starts a full LLM run. That path cannot be reused for status ingest: every status change would cost a
  model turn.
- **The session-side API.** A hub session sees only `/api/worker/events`, `/api/worker/jobs` and
  `/api/worker/mcp`, with per-session tokens. I checked the hub's session helper scripts and the session MCP config. None of these is meant for Rakazo, and none reads across agents.
- **Rakazo can already speak MCP events.** It implements the MCP events extension client (`events/list`,
  `events/poll`; `packages/adapters/src/mcp/events/event-protocol.ts`, `event-client.ts:126`) for watch
  routines. That client is per bot and wakes an LLM run, so it is not the right path for a server-side
  status cache either.

**Conclusion for question 1.** Today the hub offers no read-only, cross-agent status endpoint that
Rakazo can use without starting LLM runs. A new hub endpoint is needed: see
[Ask for the Hub Lead](#ask-for-the-hub-lead).

## Approach

Four parts, shipped as four PRs that each work alone:

1. **Goal links:** schema, tools and context.
2. **Goal status and the UI:** the status read model, the Focus board and the phone badge.
3. **Hub status ingest:** needs the hub change.
4. **Nudges:** manual first, then auto.

Parts 1 and 2 do not wait for the hub. Without hub data, a goal's hub links show as chips with status
"unknown", and the goal's status comes from Rakazo's own signals.

### 1. Structured links on scratchpad items

**New columns on `scratchpad_items`, all optional:**

| Column          | Type                              | Rule                                                             |
| --------------- | --------------------------------- | ---------------------------------------------------------------- |
| `hubTaskIds`    | `TEXT[] NOT NULL DEFAULT '{}'`    | each `^T-\d{1,7}$`, upper-cased, de-duplicated, at most 20       |
| `officeTaskId`  | `TEXT NULL`                       | 1-100 printable characters                                       |
| `officeTaskUrl` | `TEXT NULL`                       | `https:` only, at most 2,000 characters, shown as a link with `rel="noopener noreferrer"` |
| `nudgePaused`   | `BOOLEAN NOT NULL DEFAULT false`  | per-goal pause (part 4). Nat sets it in the UI. Bots cannot set it |
| `lastRunId`     | `TEXT NULL`                       | the run that last added or updated this item, or that a nudge started (part 2) |

**Tools.** The new parameters are added to the tool schemas, so bots learn them from the schema. The
parameters are camelCase, like the existing `itemId` and `includeDone`.

- `scratchpad_add` gets `hubTaskIds` (array of strings, "Hub task ids like T-1234 that work on this
  item"), `officeTaskId` ("Connext Office task id, when the item comes from one") and `officeTaskUrl`.
- `scratchpad_update` gets:
  - `hubTaskIds`, which **adds** ids. A bot that forgets the old list cannot wipe it.
  - `removeHubTaskIds`.
  - `officeTaskId` and `officeTaskUrl`, which replace the value; an empty string clears it.
  - The "nothing to update" error (`scratchpad-tools.ts:156`) counts these fields too.
- Both tools set `lastRunId` to the calling run's id.
- An invalid value is refused with `{ error }`, as today, and nothing is written.

**Context.**

- **The context line.** It becomes `- [open] title — notes (id: …; hub: T-2872, T-2880; office: 1234)`.
  The office URL is not repeated in context to save bytes; the bot gets it from `scratchpad_list`.
- **Task catalog and `scratchpad_list`.** Both return the new fields.

**Fallback for old items.** A pure `hubTaskIdsOf(item)` in `packages/core/src/goals/goal-links.ts`
returns the structured ids and also any `\bT-\d{3,7}\b` found in title or notes, with the found ones
marked `fromNotes`. It is read-time only: nothing is backfilled (D12).

**Bot instruction changes still needed** (all short, in `*.prompt.ts` files):

- `scratchpadClause` (`run-instructions.prompt.ts:247-254`) gets one sentence: "When you file hub tasks
  for an item, add their ids with `hubTaskIds`; when an item comes from a Connext Office task, set
  `officeTaskId` / `officeTaskUrl` and read that task for the full requirement before working."
- The schema descriptions alone teach the parameters. This sentence teaches *when* to use them, which
  the descriptions cannot do without growing every tool definition.
- **Nat's own per-Lead instructions** may tell Leads to put T-ids in notes. They should be changed to
  name the field. Old items keep working through the notes fallback, so this can be done at any time.
- **How a bot reads the office requirement** depends on whichever Connext Office tool or MCP it has.
  That is outside this repo; the field only records which task it is.
- **Eval.** The PR runs the tool-choice eval suite
  (`packages/testkit/src/evals/suites/tool-choice-cases.ts`) with one added case, "file hub tasks for
  an open item". It reports the result, as AGENTS.md asks for prompt changes.

**RPC, export and UI.**

- `scratchpad.create` and `scratchpad.update` accept the same fields.
- Account export and import carry them, using `.default()` for exports from older servers.
- The "Open work" section shows them as chips: hub ids and the office link. Editing links from the UI
  is out of scope.

### 2. Goal status read model

**`goalStatus(input, now)`, a pure function in `packages/core/src/goals/goal-status.ts`.** It returns
`{ status, reason, lastProgressAt, wakesAt?, stallsAt?, nudge }` for one goal. Inputs:

- the item;
- the bot's active runs;
- the item's linked routines;
- the bot's awaited replies;
- the cached hub status of the linked tasks;
- the last nudge.

**Attributing runs to a goal.** A bot has one chat, so a run is not tied to a goal by itself. A run
counts as "on this goal" when either of these holds:

- its id is the item's `lastRunId`, because the run added or updated the item;
- it was started by a nudge for that item.

Bot-level states that touch no goal are shown on the bot (see the board and badge below), not guessed
onto goals.

**Rules, evaluated in this order:**

| Status        | When                                                                                                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Needs you** | a linked hub task has `needsHuman`; or the goal's run is `waiting_input` / `waiting_takeover`; or the goal's last run ended with a bot reply that Nat has not answered (the bot's message is the latest in its thread, D7) |
| **Moving**    | a linked hub task has a running session; or the goal's run is queued, leased or running                                                                                                                                                       |
| **Waiting**   | something will wake the bot. One of:<br>- an active routine whose id is in the item's notes (the existing convention), with `nextRunAt` in the future;<br>- a linked hub task that is queued and will start by itself (`willStartAt`);<br>- the goal's run delegated to another bot and the outcome is not back yet (`bot_message`, `botOutcomeReturnedAt` null);<br>- a running cloud agent with a follow-up, started by the goal's run;<br>- the goal's run is queued with a future `wakeAt`.<br>`wakesAt` is the earliest of these |
| **Stalled**   | the item is `open` and none of the above holds                                                                                                                                                                                               |

**Further rules.**

- **Parked items.** They are shown in a collapsed "Parked" group. They are never Stalled and never
  nudged (D8).
- **Unknown hub status.** A goal whose linked hub tasks have unknown status (the hub is not configured,
  or an id is unknown) is computed from the other signals. Its row says "hub status unknown", and it is
  **not auto-nudged**. That way a missing hub integration cannot produce nudges.
- **Last progress.** It is the latest of:
  - the item's `updatedAt`;
  - the end of the goal's last run;
  - the latest hub `lastProgressAt` among its tasks.

  The board shows it as "3 h ago".
- **Turning Stalled without a server event.** A Waiting goal turns Stalled when its `wakesAt` passes and
  nothing fires. The server returns `wakesAt` and `stallsAt`, and the client re-derives the status with
  `useNow`, so it never polls.
- **Order, worst first:** Needs you, Stalled, Waiting, Moving. Within a status, the oldest last progress
  comes first.

**RPC (new, `packages/contracts/src/goals/goals-rpc.ts`, handler `apps/api/src/routes/goals.ts`):**

- `goals.list({ botId? })` returns one row per open or parked item in the current space, for bots the
  caller can see. Each row has the bot, title, status, reason, links with hub status, `wakesAt`, last
  progress and nudge state. Bot-level rows ("waiting on you, no goal", "working, no goal") are added for
  a bot whose active run is attributed to no goal.
- `goals.summary()` returns, per bot, the worst status and counts. It drives the badge.

**Queries.** Both RPCs make one bounded query per source, never one per goal:

- open and parked items: `[spaceId, botId, status]`;
- active runs of the space's bots: the same selection as `activeRunSelection`;
- active routines of those bots: `[spaceId, botId]`;
- pending `bot_message` outcomes;
- running cloud agents;
- hub cache rows: unique `(spaceId, taskId)`;
- the latest nudge per item: `[itemId, createdAt]`.

The status is then computed in memory.

**Refresh.**

- A new `SpaceChangeKind` value, `goals`, is published when:
  - an item is created, updated or removed;
  - a run ends;
  - a routine changes;
  - a hub status changes;
  - a nudge is sent.
- The web maps it to `goals.list` and `goals.summary` in `apps/web/src/lib/query/space-changes.ts`.
- `runs` and `routines` changes also invalidate the goal queries.
- Clients do not poll.

### 3. Hub status ingest

Rakazo keeps a per-space cache of the hub tasks that open or parked goals link to. Push is the main
path, with polling as the fallback.

**The cache.** A new table `hub_task_statuses`, with `(spaceId, taskId)` unique. Columns:

- `state`, `needsHuman`, `needsHumanReason`, `willStartAt`;
- `runningSessions`, `lastProgressAt`, `hubUpdatedAt`, `url`;
- `fetchedAt`.

It holds ids and states only. There is no task text, prompt or log.

**Push.** The hub POSTs a content-free `task.changed` event to a new route,
`POST /api/v1/integrations/hub/events`.

- **Which listener.** The route is mounted on the internal API listener only (3100, reached over the
  tailnet at the same address the hub already uses for Lead webhooks). It is never on the public 3101
  `inboundOnly` listener (`apps/api/src/index.ts:42`), and it needs no Funnel.
- **Checks.** The route:
  - verifies the standard-webhooks signature with its own secret;
  - deduplicates on `webhook-id`;
  - caps the body at 16 KiB.
- **What it does.** It re-reads the changed ids from the hub (signal, then read), updates the cache, and
  publishes `goals` for the spaces that link those ids. **It never starts a run.**

**Poll fallback.** A `housekeeping` entry, `reconcileHubTaskStatuses`, is added to the reconciler.

- It runs every 45 s, inside Nat's 30-60 s range. It self-gates on the 30 s tick, the same way the
  strategic sweep gates itself hourly.
- It asks for ids linked from open or parked items whose cached state is not final, and ids not
  fetched in the last 10 minutes. Requests are batches of up to 100, and at most 10 batches per pass.
- With push working, it finds few changes. Without push it is the only path, and the plan works the
  same, only up to 45 s slower.

**The credential.** It is stored in the VM's `.env` only, never in the repo. Three variables are read by
`apps/api/src/env.ts` and the worker's env, the same way as other deployment secrets:

- `HUB_OBSERVER_URL`
- `HUB_OBSERVER_TOKEN`
- `HUB_OBSERVER_WEBHOOK_SECRET`

All are optional. When unset, part 3 is off: hub chips say "unknown". The token goes into
`redactSecrets`-style log redaction and is never sent to a bot or a client. Nat puts the values into
`.env` on the VM; a hub session never does (D10).

**After a status change.** Rakazo updates the cache, publishes `goals`, and reschedules the nudge check
of the affected bots (part 4).

### 4. Nudges

**What a nudge is.** A visible message in the bot's own chat, posted by Rakazo, never by Nat:

> Rakazo: Continue the goal "‹title›" (item ‹id›). It has had no progress for 2 h and nothing is
> scheduled to wake you. Pick up where you left off. If you cannot make progress, do one of these:
> ask Nat with ask_user, schedule a follow-up and record its id in the item, or park the item with the
> reason in its notes.

- **The words.** The text lives in `packages/adapters/src/goals/goal-nudge.prompt.ts`. Every way out it
  offers moves the goal to Needs you, Waiting or Parked. So a bot that cannot progress leaves Stalled
  after one nudge instead of being nudged again.
- **How it is sent.** It goes through `sendUserMessage` with a new trigger, `goal_nudge` (D3), no
  `authorUserId`, and the `clientNonce` `goal-nudge:<itemId>:<n>`. The nonce is unique per space
  (`spaceId_clientNonce`), so a double send is a no-op. Then `wakeRun`.
- **What the run may do.** It is a normal full-tool run of the bot. Every tool approval still goes to
  Nat's cards as in any run.
- **What a nudge never does.**
  - It does not answer an ask card. A bot with a `waiting_*` run is never nudged.
  - It does not count as Nat's approval.
  - It does not change how approvals work.
- **Trigger lists.** `goal_nudge` is added to `RUN_TRIGGERS` and to the `SendUserMessageInput` trigger
  union. It is **not** added to `PERSON_RUN_TRIGGERS`: no person is waiting, so it does not get a
  person's notification behaviour. Whether a nudge run that ends with text marks the chat unread
  follows the routine rules. Finish notifications follow the bot's `notifyOnFinish`.
- **The run is tied to the goal.** The nudge sets the item's `lastRunId` to its run, so the board shows
  the goal Moving at once.

**Manual Nudge.** There is a button on each board row and in the phone goal sheet.

- It is disabled while the bot has an active run.
- It ignores the stall threshold and the backoff, and it resets the "gave up" state below.
- It is limited to one per goal per minute, so a double tap sends one.
- It works even when auto-nudge is paused, because pausing stops Rakazo, not Nat.

**Auto-nudge.**

- **The stall threshold.** Default 2 h (D1), set per user and stored as
  `User.goalStallMinutes Int @default(120)`, between 30 and 1,440 minutes.
- **The main path is a keyed Graphile job,** `goal.nudge-check:<botId>`, with run-at set to the bot's
  earliest `stallsAt`. It is replaced when:
  - a run ends (call site in `run-complete.ts`);
  - an item changes;
  - a hub status changes;
  - a routine fires or is cancelled.
- **The safety net is a housekeeping sweep,** `reconcileGoalNudges`. It self-gates to every 5 minutes on
  the reconciler tick, and it reschedules or fires any check that was missed. This follows the AGENTS.md
  rule: the work starts where it happens, with a durable keyed job as backup and a sweep only as the net.
- **The check.** In one transaction that locks the thread first, like `queueStrategicInitiativeRun`,
  it re-computes `goalStatus` and sends a nudge only if every gate passes:
  - the goal is Stalled, `open`, not `nudgePaused`, and its hub status is not unknown;
  - the user's `goalAutoNudge` is on, and `goalNudgePausedUntil` is null or past (global pause);
  - the bot's `goalAutoNudge` is on (per-bot pause), and the bot is not archived;
  - the space is not paused or being deleted, and the owner is a member with model access (the same
    checks as `strategicBotEligibility` and `memberHasModelAccess`);
  - the bot has no active run;
  - the rate limits below allow it.
- **One goal per nudge.** When several goals of one bot are Stalled, only the worst (the oldest last
  progress) is nudged. The next one waits for the per-bot spacing.

**Rate limits.** All are counted from `goal_nudges` rows, so no extra state is needed.

| Limit                                          | Default (D4)                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| Per goal, without progress since the last nudge | at most 3 automatic nudges in a row. After that the goal shows "Stalled, gave up nudging" until it makes progress or Nat nudges it by hand |
| Per goal, spacing                              | the threshold, then 2×, then 4× (2 h, 4 h, 8 h with the default)      |
| Per bot                                        | at most 1 automatic nudge per 30 minutes                              |
| Per user                                       | at most 20 automatic nudges per 24 h. Over that, nudges are skipped and the board header says so |
| A nudge run that failed                        | counts as no progress. Two failed nudge runs in a row stop auto-nudge for that bot for 24 h, like strategic check-ins' failure backoff |

**Pauses.**

- **Global.**
  - `User.goalAutoNudge Boolean @default(false)` is the master switch. It is off on first deploy (D2).
  - `User.goalNudgePausedUntil DateTime?` is a pause. The Focus board header offers "Pause auto-nudge"
    with the choices 1 h, until tomorrow 08:00, and until I resume (stored as far future).
- **Per bot.** `Bot.goalAutoNudge Boolean @default(true)`. It is in the bot settings `advanced`
  section, next to `dailyCheckIns`, and also as a menu item on the board's bot group.
- **Per goal.** `ScratchpadItem.nudgePaused`, a toggle on the row. Only the UI and RPC can set it; the
  bot tools cannot.
- **Visibility.** Every pause is visible on the board: the row shows "auto-nudge paused" and the source
  of the pause.

**Audit trail.**

- **The `goal_nudges` table** (new). Columns:
  - `id`, `spaceId`, `botId`, `itemId`, `userId`;
  - `kind`: `auto` or `manual`;
  - `outcome`: `sent`, `gave_up` or `skipped_limit`;
  - `runId`, `actorUserId` (manual only), `stalledSince`, `createdAt`.

  Indexes `[itemId, createdAt]`, `[botId, createdAt]`, `[userId, createdAt]`. Rows are kept 90 days,
  pruned by a housekeeping step that copies `reconcileAuditLog`. Skips are recorded only when they
  change what the board shows (a give-up, or a cap reached), so there is no row per tick.
- **The audit log.** Each sent nudge also writes `recordAuditEvent` with action `goal.nudge`:
  - actor `{ type: "system", label: "auto-nudge" }` for auto nudges;
  - the user for manual ones;
  - target the bot, with `runId`, `threadId` and metadata `{ itemId, kind }`.
- **On the board.** Each row shows the last nudge ("nudged 40 min ago, 2 of 3"). A history popover reads
  `goal_nudges`.

**Daily check-ins.** The existing strategic check-in keeps running unchanged. Its tools are limited to
`ask_user`, so it reports and does not continue. It also skips items whose notes hold a pending
follow-up. The two can overlap on the same stale goal: at most one check-in a day, plus nudges. This is
accepted for now (D14), so the upstream file stays untouched.

### UI

**Focus board, desktop.**

- **Route.** `/app/focus`, a lazily loaded page in `apps/web/src/pages/focus/`, a new folder. It is
  routed like `/app/board` but without the lab gate.
- **Entry points.**
  - A target icon button "Focus" in `sidebar-header.tsx`, next to Activity. It shows in the mini rail
    too, because it is a page, not a sidebar mode.
  - The Focus entry in the phone footer menu, next to Board.
- **Header:**
  - counts per status;
  - the auto-nudge switch and its pause menu;
  - the stall threshold;
  - a "Hide moving" filter.
- **Rows, worst first, grouped under bot headers when there are several bots.** Each row shows:
  - the status chip, with an icon and a text label (never colour alone);
  - the goal title;
  - "last progress 3 h ago";
  - the reason ("follow-up at 14:00", "T-2872 waiting on you", "nothing scheduled");
  - hub chips (id and state, linking to the hub `url`), and an office chip linking to `officeTaskUrl`;
  - nudge state;
  - actions: Open chat, Nudge, and the per-goal pause toggle.
- **The parked group** is collapsed at the bottom.
- **Bot-level rows.** "Waiting on you, no goal linked" is shown for a waiting run that touched no goal.
  Its Open chat action goes to the card.
- **Copy** is quoted in the PR, has no em dashes (`no-em-dash-copy`), and uses Lingui `t`. It does not
  run `intl:extract`.

**Phone badge and goal sheet.**

- **The badge.** `sidebar-roster.tsx` gets a fork-only `goalBadge` prop. In the avatar wrapper (409)
  it renders a small status mark at the **leading-bottom** corner (`-start-0.5 bottom-0`). The
  trailing corners keep the error dot (bottom-end) and the unread dot (top-end), unchanged.
- **Where it shows.** On the phone rail, the desktop mini rail and the full list. In list mode it sits
  inline before the unread dot.
- **What it shows (D9).** By default only Needs you and Stalled. An icon tells them apart, as well as a
  token colour: `warning` for Needs you, `muted-foreground` with a pause glyph for Stalled. The
  `destructive` red stays the error dot's.
- **Accessibility.** Its text joins the tile's `aria-describedby` with its own sr-only id ("2 goals
  stalled").
- **Tapping.**
  - The badge has a 24 × 24 px hit area made with a pseudo-element. Tapping it opens a bottom `Sheet`
    listing that bot's goals: the same rows as the board, stacked, with the Nudge button.
  - Tapping anywhere else on the tile opens the chat, as today. Long-press keeps the context menu.
  - On desktop, clicking the badge opens `/app/focus?bot=<id>`.
- **Code layout.** The new code is in `sidebar/goal-badge.tsx` (22 of 40 files), wired at call sites
  only. `phone-rail.tsx` is unchanged.

**Expo app.** It gets nothing new. It degrades safely: it ignores the new fields and keeps showing the
open work. The web phone layout is what Nat uses on the Fold (`phone-bots-rail.md`).

## Ask for the Hub Lead

The Hub Lead owns the hub. This is the read-only, cross-project access Rakazo needs. Nothing here lets
Rakazo start, stop, approve or message hub sessions.

**H1. An observer token.**

- **What it is.** A new token kind, `observer`, read-only. It is scoped to a configured list of projects
  (Nat's), not to one agent. It sees tasks filed by any agent or lane in those projects.
- **Where it lives.** On the hub host beside the agent tokens, for example
  `<hub-config-dir>/observer-tokens/rakazo`. It is at least 32 random bytes.
- **What it cannot do.** It is refused on every write path and on `/api/worker/*`.

**H2. A batch read.** `GET /api/observer/tasks?ids=T-2872,T-2880` (at most 100 ids). It returns:

```json
{
  "tasks": [
    {
      "id": "T-2872",
      "project": "rakazo",
      "agent": "<agent or lane name>",
      "state": "queued | running | needs_input | in_review | testing | pr_open | done | failed | cancelled | unknown",
      "needsHuman": true,
      "needsHumanReason": "question | approval | blocked | pr_review",
      "willStartAt": "2026-12-05T14:00:00Z",
      "sessions": [{ "id": "s-…", "mode": "work | review | test", "state": "running | waiting | ended", "startedAt": "…", "endedAt": null }],
      "lastProgressAt": "2026-12-05T11:02:00Z",
      "updatedAt": "2026-12-05T11:02:00Z",
      "url": "https://<hub>/tasks/T-2872"
    }
  ]
}
```

- **Unknown ids.** An unknown or out-of-scope id comes back as `{ "id": …, "state": "unknown" }`, not as
  an error, so one bad id does not fail the batch.
- **No content.** There is no prompt, log, result or title text. This keeps private-line redaction out
  of scope, and Rakazo stores none of it.
- **`willStartAt`** is set only when the task will start by itself (queued behind a lane, scheduled,
  waiting on a dependency that finishes by itself).
- **`lastProgressAt`** is the last real step: a turn end, a commit, a PR or a state change. A heartbeat
  does not count.

**H3. A change feed.** `GET /api/observer/tasks?changed_since=<cursor>&limit=200` returns
`{ tasks, cursor }` for tasks changed after the cursor. It lets the poll be cheap.

**H4. Push.**

- **The event.** The hub POSTs `{ "type": "task.changed", "id": "T-2872", "seq": 123, "updatedAt": "…" }`
  to a configured Rakazo URL, `<rakazo>/api/v1/integrations/hub/events`, on every state,
  `needsHuman` or `lastProgressAt` change of a task in scope.
- **Signing.** Signed in standard-webhooks mode with its own secret, separate from every Lead's webhook
  secret, at least 32 bytes.
- **Delivery.** At least once, with retries and backoff. Rakazo deduplicates on `webhook-id`.
- **Address.** Delivered over the tailnet only.

**H5. Limits.** Rakazo calls H2 or H3 at most once per 45 s, plus once per push, with at most 100 ids
per call. A `429` with `Retry-After` is respected.

**Questions for the Hub Lead:**

- (a) Is a `T-xxxx` task one-to-many with sessions, as assumed?
- (b) How is "queued, will start by itself" represented today?
- (c) Do the existing per-agent webhooks already carry task state events? If so, H4 can reuse their
  format.
- (d) What is the full tool list of the agent MCP? Does `list_sessions` take filters?

**What Rakazo does with it:**

- the token and the webhook secret go into the VM `.env`;
- part 3 reads H2 and H3 and accepts H4;
- the poll runs only while goals link to non-final tasks.

## Schema and migration (question 3)

**One additive migration, `2027011200000x_focus_board_goals`** (the timestamp follows the latest at
merge time):

- **`scratchpad_items`:** `ADD COLUMN` for `hubTaskIds`, `officeTaskId`, `officeTaskUrl`, `nudgePaused`
  and `lastRunId`. The existing row policies cover new columns. Optionally a GIN index on `hubTaskIds`,
  only if the hub ingest looks items up by task id. Recommendation: no index, because the lookup is per
  space and small.
- **`bots`:** `goalAutoNudge BOOLEAN NOT NULL DEFAULT true`.
- **`users`:** `goalAutoNudge BOOLEAN NOT NULL DEFAULT false`, `goalNudgePausedUntil TIMESTAMP(3) NULL`,
  `goalStallMinutes INTEGER NOT NULL DEFAULT 120`.
- **`CREATE TABLE goal_nudges` and `hub_task_statuses`.** Both get `spaceId` with an FK to `spaces`
  `ON DELETE CASCADE`. They also get `ENABLE ROW LEVEL SECURITY` with the same three policies the
  tenant tables use (`_system`, `_previous_release`, `_tenant` on `app.space_id`), and an entry in
  `ROW_SECURITY_MODELS`. `goal_nudges.itemId` is an FK to `scratchpad_items` `ON DELETE CASCADE`.
- **No index is built on a large table in this migration,** so nothing needs a separate
  `CONCURRENTLY` migration. The new tables start empty.

**Safety on the live VM.**

- **Additive only.** Every column is nullable or has a constant default. On Postgres 11 and later that
  is a metadata-only change with no table rewrite, and the lock is brief.
- **The previous release ignores the new columns and tables.** Rolling the code back with
  `rollback-vm.sh` (`docs/plans/self-host-vm-update.md`) leaves a working database without
  `--restore-db`.
- **No `-- deferred` migration is needed,** because nothing is dropped.
- **It runs at the next `rakazo.service` start,** from `scripts/dev.mjs:576-583`, under its advisory
  lock. That restart is Nat's deploy step. The VM checkout must first be moved from upstream `main` to
  the fork, which is a separate decision for Nat (out of scope here).
- **Before that restart, Nat takes the database backup** that the VM update script already takes.

**Performance with many bots.**

- **Example size.** Fifty bots with 40 open items each is 2,000 items.
- **One `goals.list` call** is about seven indexed queries returning a few thousand small rows, plus an
  in-memory pass. Notes are scanned for `T-` ids only for items with no `hubTaskIds`. That costs at most
  8 MB of text in the worst case, and well under 1 MB in practice. A later step could cache the result
  per `updatedAt` if profiling shows a need.
- **`goals.summary`** uses the same queries without notes or links. It runs only when a `goals` signal
  arrives, never on a timer.
- **The nudge check** runs per bot, from a keyed job, and reads only that bot's rows. The 5-minute safety
  sweep pages bots by id, 100 at a time, as the strategic sweep does.
- **Hub polling** is bounded by the number of non-final linked tasks: at most 10 requests per 45 s.

## Steps

**PR 1. Goal links (no hub needed).**

1. Migration, part 1: the `scratchpad_items` columns only.
2. Contracts:
   - `scratchpad.ts` gets the fields and validators (`HubTaskId`, `OfficeTaskUrl`), plus the update input
     in `bots-rpc.ts`.
   - Account export and import with `.default()`.
3. `packages/core/src/goals/goal-links.ts`: `hubTaskIdsOf` and the notes fallback.
4. Tools: the schema fields in `builtin-work.tool-definition.ts`, the handlers in `scratchpad-tools.ts`
   (merge and remove semantics, `lastRunId`), and the pass-through in `run-tools-tasks.ts`.
5. Context line, task catalog, `scratchpadClause` sentence, and the eval case.
6. API `memory.ts` create and update spreads, and chips in `ScratchpadSection.tsx`.

**PR 2. Goal status, board and badge.**

7. `packages/core/src/goals/goal-status.ts` (pure) and its unit tests.
8. `packages/db/src/goals/goal-read-model.ts`: the bounded queries.
9. `goals.list` and `goals.summary` contract and route. The `goals` `SpaceChangeKind`, published from
   scratchpad writes, run completion and routine changes, at call sites only.
10. Web:
    - `apps/web/src/pages/focus/` page and route;
    - the sidebar header entry and the phone footer entry;
    - `sidebar/goal-badge.tsx` and the goal sheet;
    - the `space-changes.ts` mapping.

**PR 3. Hub ingest (after the hub ships H1-H4).**

11. Migration: `hub_task_statuses`.
12. Hub status code, in new modules under `packages/adapters/src/goals/`:
    - `hub-observer-client.ts`, with bounded JSON reads, a timeout and `secureFetch`-style egress checks;
    - `hub-events-route.ts`, mounted on 3100 only;
    - `reconcileHubTaskStatuses` in housekeeping.
13. Env: `HUB_OBSERVER_URL`, `HUB_OBSERVER_TOKEN` and `HUB_OBSERVER_WEBHOOK_SECRET` in `apps/api/src/env.ts`
    and the worker, all optional. Document them in `docs/plans/self-host-vm-update.md`'s env list,
    names only.

**PR 4. Nudges.**

14. Migration: `goal_nudges`, the `bots` and `users` columns, and `nudgePaused`, which is used from here
    on.
15. `goal_nudge` trigger. `packages/adapters/src/goals/goal-nudge.ts` holds eligibility (pure), limits,
    the send (thread lock, `sendUserMessage`, `wakeRun`) and the audit. `goal-nudge.prompt.ts` holds the
    text.
16. Manual nudge RPC and button. Pause RPCs: user preferences, the bot setting, and the item toggle.
17. Auto-nudge: the keyed `goal.nudge-check` job (job type in `background-jobs.ts`), call sites in
    `run-complete.ts` and the scratchpad, routine and hub writers, the `reconcileGoalNudges` sweep, and
    `goal_nudges` retention.
18. Board header controls: switch, pause menu, threshold. Row nudge state and history.

**Each PR** runs `pnpm format`, `pnpm checks` and the unit tests of the touched packages with
`hub-run`. Postgres and e2e suites run in the test lane.

**Deploy (Nat, not a hub session):**

- point the VM checkout at the fork;
- fill in `.env` for PR 3;
- restart `rakazo.service`;
- check the board;
- turn auto-nudge on when ready.

## Tests

**Unit (vitest, next to the source):**

- **`goal-links.test.ts`:**
  - valid and invalid `T-` ids, upper-casing, de-duplication, the 20-id cap;
  - notes fallback (`T-12` too short, `T-2872.` with trailing punctuation, ids inside URLs);
  - `https`-only office URLs.
- **`goal-status.test.ts`.** A table of cases:
  - each status;
  - the precedence order;
  - parked is never Stalled;
  - unknown hub status;
  - `wakesAt` in the past turns the goal Stalled;
  - a bot-level waiting run with no goal;
  - an unanswered bot reply gives Needs you;
  - `lastProgressAt` takes the latest source;
  - sort order.
- **`goal-nudge.test.ts`** (pure eligibility):
  - every gate (global switch, pause-until, per-bot, per-goal, active run, archived, paused space, model
    access);
  - backoff spacing;
  - give up after 3;
  - per-bot and per-user caps;
  - failed-run backoff;
  - a manual nudge bypasses threshold and backoff but not an active run;
  - one per minute.
- **`scratchpad-tools.test.ts`:** add and update with the new fields, merge and remove semantics,
  invalid values refused with nothing written, `lastRunId` set.
- **`scratchpad-context.test.ts`:** the line format with links, and the 4 KiB budget still holding.
- **Hub client:** response parsing, unknown ids, oversized body, timeout. Events route: signature,
  duplicate `webhook-id`, 16 KiB cap, and no run is created.

**Postgres tests (test lane):**

- **Migration and RLS.** The migration applies on a copy of the current schema. `row-security.postgres.test.ts`
  covers `goal_nudges` and `hub_task_statuses`: tenant isolation across spaces.
- **Nudge idempotency.** Two concurrent sends for the same item produce one message and one run (unique
  `clientNonce`). No nudge is sent while a run is active.
- **Account export, then import,** round-trips the new item fields.

**E2E (Playwright, `apps/web/e2e/focus/`, new):**

- **`focus-board.spec.ts`** (1400×900):
  - seed through `rpc` two bots with goals in each status;
  - rows are in worst-first order;
  - the chips render, and the Nudge button posts a message in the bot's chat;
  - the pause toggles show on the row.
- **`phone-goal-badge.spec.ts`** at 390×844 with the phone rail on:
  - the badge is at the leading-bottom corner;
  - `data-roster-unread-dot` is still present and unchanged on an unread bot;
  - tapping the badge opens the goal sheet;
  - tapping the tile still opens the chat.
- **Existing specs stay green unchanged:** `phone-sidebar-rail.spec.ts`, `sidebar-mini-resize.spec.ts`
  and `mobile-sidebar-swipe.spec.ts`.

**Manual, after deploy (Nat):**

- **On the phone.** The badge is readable on the Fold cover screen.
- **A real Stalled goal.** With a 30-minute threshold for the test, see one auto nudge, the bot
  continuing, and the row turning Moving. Then pause globally and check that nothing fires.
- **With the hub configured:**
  - a running hub session shows Moving within a few seconds (push);
  - with the webhook disabled, it shows within about 45 s (poll).

## Risks and containment

| Risk | Containment |
| ---- | ----------- |
| A bot that cannot progress is nudged in a loop, costing model spend | The give-up after 3 nudges without progress, backoff, per-bot and per-user caps, failure backoff. The nudge text offers three exits that leave Stalled. Auto-nudge ships off (D2). |
| A nudge lands while Nat is mid-conversation or the bot waits on him | Never with an active or waiting run. An unanswered bot reply counts as Needs you (D7), which is never nudged. |
| A nudge is mistaken for Nat's consent | It has no `authorUserId` and carries a "Rakazo:" prefix. It cannot answer cards. Approvals are unchanged, and the nudge run asks Nat as any run does. |
| The wrong goal gets the blame, because runs are attributed only through `lastRunId` | Bot-level rows show unattributed work instead of guessing. A bot that works without touching the item shows Stalled until it updates the item. The nudge text asks it to update the item, which teaches the habit. |
| A missing or broken hub integration produces false Stalled goals | Unknown hub status is never auto-nudged and is labelled on the row. |
| The hub token leaks | It lives in `.env` only, is read only on the server, is redacted from logs, and is read-only and project-scoped on the hub side (H1). |
| Notes fallback finds a wrong `T-` id (for example a quoted example) | Shown as "from notes". The hub answers `unknown` for an id outside scope. A bot or Nat can set the field to override. |
| The hub client breaks AGENTS.md's vendor rule (a one-off integration with one service's own API, configured by service-specific env vars) | Deliberate and fork-only, like the rest of this plan. It is never offered upstream. The client sits in its own module (`packages/adapters/src/goals/hub-observer-client.ts`), behind the `goals` read model, so dropping it leaves parts 1, 2 and 4 working on Rakazo signals alone. |
| Upstream merge conflicts | New modules hold the logic. Existing files change at call sites, schema lines and tool definitions. The tool definition and `scratchpad-tools.ts` edits are the largest, at about 40 lines. |
| Overlap with the daily strategic check-in | Accepted (D14). At most one extra check-in a day, and it cannot act. |
| Board load with many bots | Bounded per-source queries with existing indexes, and refresh on signal only. Measured in the Postgres test with 50 bots × 40 items. |

## Out of scope

- Editing goal links from the UI, and creating goals from the board.
- The Expo app, and any `packages/ui-web` change.
- Reading Connext Office itself: Rakazo stores only the id and link.
- Any hub-side code (the Hub Lead owns H1-H5).
- Changing approvals, the strategic check-in, or the unread and notification rules.
- Quiet hours for nudges.
- Anything upstream (`elie222/rakazo`), moving the VM checkout to the fork, and any deploy.

## Decisions for Nat

- **D1. Stall threshold before an auto nudge.**
  - (a) **Recommended:** 2 h default, one setting per user (30 min to 24 h) on the board header.
  - (b) The same, plus a per-bot override for bots with long natural pauses.
- **D2. Auto-nudge on first deploy.**
  - (a) **Recommended:** off. Nat watches the board for a few days, then switches it on.
  - (b) On from the first start.
- **D3. How a nudge appears and runs.**
  - (a) **Recommended:** a visible "Rakazo:" message with a new `goal_nudge` trigger. It is a full-tool
    run, not counted as a person waiting.
  - (b) Reuse `follow_up`. Less contract change, but it counts as "a person waiting right now"
    (`PERSON_RUN_TRIGGERS`), which changes notification behaviour.
  - (c) Hidden, like a webhook delivery. Nat cannot see why the bot woke.
- **D4. Loop limits.**
  - (a) **Recommended:**
    - 3 auto nudges without progress, then give up;
    - backoff ×1, ×2, ×4;
    - per bot, 1 per 30 min;
    - per user, 20 per day.
  - (b) Stricter: 1 auto nudge per goal until progress.
- **D5. Pause levels.**
  - (a) **Recommended:** global (switch plus "pause until"), per bot, and per goal.
  - (b) Global and per goal only.
- **D6. What counts as "will wake the bot".**
  - (a) **Recommended:** only wakes linked to the goal. That means a follow-up routine whose id is in the
    item, a queued linked hub task, or an awaited reply from the goal's own run.
  - (b) Also any active routine of the bot due within 24 h. Fewer false Stalled goals, but a daily
    unrelated routine would hide a real stall.
- **D7. The bot replied and Nat has not answered.**
  - (a) **Recommended:** Needs you, never nudged.
  - (b) Stalled.
- **D8. Parked goals.**
  - (a) **Recommended:** in a collapsed Parked group, never Stalled or nudged.
  - (b) Treated like open goals.
- **D9. Phone badge content.**
  - (a) **Recommended:** only when the bot's worst status is Needs you or Stalled. The avatar already
    animates while working.
  - (b) All four statuses on every bot with goals.
- **D10. Where the hub credential lives.**
  - (a) **Recommended:** the VM `.env` (`HUB_OBSERVER_*`), like other deployment secrets.
  - (b) Rakazo's vault, through the SFTP secret-source reference from `admin-bot-secret-references.md`.
    No value goes in `.env`, but it is more moving parts for a server-level integration.
- **D11. How Rakazo reads hub status.**
  - (a) **Recommended:** the new observer endpoints plus push (H1-H5).
  - (b) No hub change: the server calls each Lead's own agent MCP `list_sessions` with that Lead's
    stored credential and merges the results. It needs no Hub Lead work. But it uses bot credentials
    outside runs, does N calls per poll with no push, misses lanes without a Rakazo bot, and depends on
    tool output text.
- **D12. Old items with T-ids in notes.**
  - (a) **Recommended:** read-time fallback only.
  - (b) A one-time backfill into `hubTaskIds`. That is a data write on the live database.
- **D13. Where the board lives.**
  - (a) **Recommended:** the page `/app/focus`, opened from the sidebar header and the phone footer menu.
  - (b) A sidebar mode like Activity. No new page, but cramped for the row actions.
- **D14. Overlap with daily check-ins.**
  - (a) **Recommended:** leave the strategic check-in unchanged for now.
  - (b) Skip a bot's daily check-in when auto-nudge is on for it. That is an edit in an upstream file.
