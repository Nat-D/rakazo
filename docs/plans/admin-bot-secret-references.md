# Plan: let an admin bot wire another bot's MCP server and webhook secret by reference

Status: proposal, for review as a plan. No code in this PR.
Date: 2026-12-01
Nothing here is live until the owner deploys.

## 1. Problem

Connecting a Rakazo Lead to the Claude Session Hub takes three steps today:

1. Read the hub agent token and `.webhook-secret` on the hub host
   (`<hub-config-dir>/agent-tokens/<agent>` and `<agent>.webhook-secret`).
2. Create an MCP server (e.g. `session-hub-thaitex-lead`, `https://hub.example.test:8443/mcp`,
   token as auth) and assign it to that Lead only.
3. Set that Lead's webhook signing secret.

the admin bot (the orchestrator bot) cannot do this alone, and an operator has to do steps 2 and 3, because:

- the admin bot's rule is that it never sees secret values, but `add_mcp_server` takes the token as a plain
  `secret` / `headers` argument (`packages/adapters/src/mcp/mcp-server-tool.ts`, `parseMcpServerToolArgs`).
  The value would sit in tool args, the transcript and the model context.
- `request_secret` only accepts a value a human types into a masked card (`docs/bot-secrets.md`).
- `add_mcp_server` has only `assign_to_self` (`assignToSelf`), so a new server can go only to the caller.
  `BotMcpServer` rows (unique on `botId, serverId`) exist, but no tool writes one for another bot.
- No tool sets another bot's webhook secret. The API has `bots.rotateWebhookSecret` (the server generates
  the value) and `bots.revealWebhookSecret` (`packages/contracts/src/bots/bots-rpc.ts`), both UI-only.
  `update_bot` with `bot_id` covers name, description, color, notifications and computer only.
- Every `add_mcp_server` call raises an approval card for the owner.

Goal: the admin bot does steps 2 and 3 for a Lead it manages, taking the values from a reference, so no secret
value is ever in the bot's context, tool args, logs or transcripts. the owner still approves.

## 2. Existing pieces (and what each does not do)

| Tool / API | Covers | Gap |
|---|---|---|
| `update_bot` (+`bot_id`) | profile, color, notifications, computer of a child | no MCP, no webhook secret |
| `set_child_instructions` | child instructions; always a card, no "Always allow" | pattern to copy for approval |
| `set_child_bot_model` | child model/thinking; always a card | same |
| `request_secret` | human-typed masked value into the vault | no value-from-reference path |
| `secret_request` | bot asks the backend to inject a vault credential into an HTTP call | HTTP only; never reaches MCP config or the webhook secret |
| `add_mcp_server` | create + optional assign to self | value as arg; self only |
| `list_fleet` | which bots exist, which the caller created | none |
| "Manage other bots" bot setting | gate for fleet tools; re-checked per call; user-started runs only | no per-target scoping |

`docs/fleet-management.md` says management tools must not "read, request or change secrets", and refuses
credentials in instructions and profile fields. This plan is a deliberate, narrow exception: it changes
secrets by reference, and never reads them.

## 3. Approach

Three small additions plus one shared mechanism. The bot passes **names, never values**.

### 3.1 Secret references (the shared mechanism)

A reference is `{ source, key }`, resolved server-side at execution time, after approval, inside the
backend. The model sees the reference name, a length and a fingerprint, never the value.

- `source` is a **named secret source registered by the owner** (in settings or deployment config), not a
  bot-supplied host or path. Each source declares:
  - `kind`: `ssh_file` (a host the deployment can reach over SSH/tailnet) or `store` (Infisical, already
    supported, `docs/infisical-secrets.md`).
  - for `ssh_file`: host, user, a pinned host key, a path **prefix** (e.g.
    `<hub-config-dir>/`), and a read-only key held in the existing encrypted secret store.
  - `allowedUses`: any of `mcp_credential`, `webhook_secret`.
  - for `mcp_credential`: the allowed destination origins (e.g.
    `https://hub.example.test:8443`).
  - which managing bots may use it, and optionally an explicit list of target bots (see 3.4).
- `key` is a path relative to the prefix (`agent-tokens/thaitex-lead`,
  `agent-tokens/thaitex-lead.webhook-secret`), validated: no `..`, no absolute path, no symlink escape
  (`realpath` on the remote, re-checked against the prefix), at most 16 KiB (the existing secret limit),
  one trailing newline trimmed.
- Resolution happens in the executor worker, never in the run's shell and never through the bot's
  computer. The value is registered with the run's secret filter (`redactSecrets`) immediately, held in
  memory only for the call, then dropped. Errors are generic ("could not read reference") plus a coded
  reason; remote stderr is not forwarded.

Why a registry and not "any path the bot names": a bot that can name any path and any endpoint could read
an unrelated file, set it as the header of an MCP server it points at its own endpoint, and exfiltrate it.
The registry binds source, allowed use and allowed destination, so the worst a bot can do is what the owner
already allowed.

### 3.2 Tools

1. **`add_mcp_server` (extended).** New optional args:
   - `assign_to_bot_id`: assign to a managed bot instead of self (`assign_to_self` stays; the two are
     exclusive and the default is unchanged).
   - `secret_ref` and `header_refs` (e.g. `{ "Authorization": { source, key, prefix: "Bearer " } }`) as
     alternatives to `secret` / `headers`. A literal and a ref for the same slot is refused. The tool
     description tells bots to prefer refs.
2. **`assign_mcp_server`** (new, tiny): `{ server_id, bot_id, action: "assign" | "unassign" }` for
   reassigning an existing server. It writes or removes a `BotMcpServer` row only and never touches the
   server's credential.
3. **`set_child_webhook_secret`** (new): `{ bot_id, secret_ref }`. Stores the value as the bot's webhook
   secret (`Secret` kind `webhook`, `Bot.webhookSecretId`), replacing the previous one in one transaction
   (same lock-and-replace shape as `child-bots.ts`). Setting a **chosen** value is new: today the server
   only generates one (`rotateWebhookSecret`). We add a repository function that takes a value and reuses
   the existing encryption and the `kind: "webhook"` row. The result is `{ configured: true, length,
   fingerprint }` only.
4. **`verify_secret_ref`** (new, read-only): `{ ref, against: { bot_webhook: bot_id } | { mcp_server:
   server_id } }` returns `{ match, length, fingerprint }`. The comparison is server-side and
   constant-time. It is used after a set, and later to detect drift (the hub rotated the file and Rakazo
   was not updated).

All four are **management tools**: gated by "Manage other bots", re-checked per call, available only to
runs the user started, and not given to subagents (existing rules in `docs/fleet-management.md`).
`add_mcp_server` keeps its current behaviour when none of the new arguments is used.

### 3.3 Verifying a match without revealing the value

- **Match**: `verify_secret_ref` returns a boolean from a server-side constant-time comparison. This is
  the primary check.
- **Length**: always returned. It also catches the usual mistake, a stray trailing newline.
- **Fingerprint**: the first 8 hex characters of `SHA-256(value)`, returned only for values of at least
  24 bytes, where an 8-hex prefix reveals nothing useful about a high-entropy token. Shorter values
  return match and length only. the owner can reproduce it on the hub host (`sha256sum <file> | cut -c1-8`) and
  compare it with the approval card. A keyed fingerprint is rejected because the owner could not reproduce it
  by hand.
- Length and fingerprint appear on the approval card and in the audit event.

### 3.4 Permission model

A bot may use these tools on a target only if all of these hold:

1. "Manage other bots" is on for the caller (the existing switch, checked per call).
2. The target is in the caller's **management scope**. v1: bots the caller created (the "created by"
   marker from `list_fleet`), **or** bots the owner listed in the source's `managedTargets`. the admin bot over its child
   Leads is the first case; hand-made Leads are the second.
3. The source allows the caller, the use, and (for MCP) the endpoint origin.
4. The target is in the same space and account as the run (existing rule; nothing cross-space).
5. The run was started by the user. In a run that has received a messaging-channel or webhook message,
   every change needs approval for the rest of the run and "Always allow" is ignored (existing rule).

There is no tool that returns a value, and a bot cannot set its own webhook secret (that stays a UI
action).

### 3.5 Approvals

v1: **a card every time, allow/deny only, no "Always allow", not skipped by auto-review**, as for
`set_child_instructions`. The card shows, resolved before the pause:

- MCP: name, slug, transport, endpoint, target bot, the header or secret **name** (not value), source and
  key, length and fingerprint. The stored request is what replay applies (the principle of
  `prepareChildBotUpdate`), so the card is exactly what runs.
- Webhook: target bot, source and key, length, fingerprint, and whether it replaces an existing secret.
- If the value at the reference changes while the card waits, approving does not apply it: the
  fingerprint is re-read at execution and compared with the card's, and the bot must ask again.

Standing approval: only the owner can grant it, as an optional per-source rule: allow
`<source> -> set_child_webhook_secret / add_mcp_server` for these target bots and this origin only, with a
daily cap and an expiry. It does **not** cover new sources, widened origins, targets outside scope, or
runs that have received channel or webhook messages. This is phase 3; v1 needs none, because wiring a
Lead is rare and a card is cheap. It never changes how approvals work for people: a bot cannot click
Allow as the owner.

### 3.6 Audit logging

Using the existing audit log, which already excludes tool arguments and values:

- `credential.created` / `credential.changed` for the MCP credential and the webhook secret: actor is the
  bot, target is the secret or server id, metadata `{ source, key, length, fingerprint, targetBotId,
  via: "ref" }`.
- New `bot.mcp_server.assigned` / `.unassigned` (server id, target bot, actor, approver).
- `approval.decided` as today.
- `tool.call` for `verify_secret_ref` with `{ outcome, match }`.
- New `secret_source.read` for each resolution (source, key, outcome, bytes), so reads can be matched with
  the owner's host logs.
- Rule denials (target out of scope, wrong origin, source not allowed) are `tool.call` with
  `outcome: denied` and a reason code.

## 4. Alternatives rejected

| Alternative | Why not |
|---|---|
| `add_mcp_server` takes any file or SSH path from the bot | Exfiltration: the bot picks both the path and the destination. The registry (3.1) removes both choices. |
| the admin bot reads the files with its computer's shell and passes the value as an arg | The value enters context and transcripts, which is what we must avoid. |
| Give the admin bot a command variable and script it | Command variables are readable by the bot's shell (stated in `bot-secrets.md`), and no API sets the webhook secret anyway. |
| Extend `request_secret` to accept a ref | `request_secret` makes a vault item usable only over HTTP by `secret_request`; MCP credentials and webhook secrets live elsewhere. |
| Add these fields to `update_bot` | `update_bot` is low-risk by design and needs no card by default; mixing would weaken that. Separate tools can always require a card. |
| Let the bot generate the secret (`rotateWebhookSecret`) | The hub already holds its secret; Rakazo must be set to that value. |
| One hub-specific `connect_hub_agent` tool | The ref mechanism covers it and other services. |
| Keep an operator doing steps 2 and 3 | Works, but keeps a human copy-pasting secrets. |

## 5. Steps (smallest change first)

Phase 1, the smallest useful slice: webhook secret and MCP by ref for `ssh_file` sources, a card every
time.

1. Contracts: `SecretRef`, `SecretSource` and the tool argument schemas (`packages/contracts`).
2. DB: a `SecretSource` table (name, kind, config JSON, encrypted credential id, allowed uses, origins,
   managed targets, allowed bots). `BotMcpServer` already exists. Additive migration only; the owner applies it
   on deploy, never from a session.
3. Core: resolver interface (`resolve(ref, ctx) -> { value, length, fingerprint }`), path validation,
   fingerprint helper, constant-time compare.
4. Adapters: the `ssh_file` resolver (pinned host key, read-only, 10 s timeout, size cap, argument
   vector with no shell interpolation, remote `realpath` check); one permission function shared by all
   four tools; the tools wired through the existing fleet-tool and approval code (`fleet-tools.ts`,
   `child-bot-settings.ts`, `approval-ask.ts`), with the `add_mcp_server` extension sharing
   `addMcpServerFromTool`.
5. DB repo: `setWebhookSecretValue(botId, value)` beside the rotate path.
6. Web settings: a "Secret sources" page for the owner to create, edit and delete sources; the only value input
   is the SSH key (masked, write-only).
7. Docs: `docs/fleet-management.md`, `docs/bot-secrets.md`, `docs/self-host-audit-log.md`; amend the
   "cannot touch secrets" line to describe this exception.

Phase 2: the `store` (Infisical) resolver; `verify_secret_ref` drift checks from a routine.
Phase 3: optional standing-approval rules on sources (3.5).

## 6. Risks and containment

1. **Value leaks into context or logs.** Resolution only after approval and only in the executor; the
   value is in the secret filter before use; arguments hold only refs; errors are generic; the audit log
   excludes values. A sentinel leak test (section 7) enforces it.
2. **A token is sent to an attacker's endpoint.** The source binds allowed origins; the endpoint is
   re-checked with the existing `assertSafeRemoteUrl` / `assertNoMcpEndpointCredential`; the origin is on
   the card.
3. **Path traversal or symlink escape on the host.** Relative keys only, no `..`, remote `realpath` under
   the prefix, size cap, and a dedicated read-only account (open question 2).
4. **A prompt-injected bot wires the wrong thing.** Management tools stay unavailable to non-user runs; a
   card is required for the rest of any run that received outside content; the owner sees target, endpoint and
   fingerprint.
5. **Confused deputy, wrong target.** Scope rule 3.4; target name and id on the card; "Always allow"
   never offered.
6. **Reference changes between card and run.** The fingerprint is re-checked at execution; a mismatch
   aborts.
7. **A new secret-reading capability in the backend.** Reads only from sources the owner registered; the SSH
   credential never reaches the model; every read is audited; unavailable when `secretStore` is not
   configured (same check as `add_mcp_server`).
8. **Weak fingerprint for short secrets.** Not returned below 24 bytes.
9. **Approval fatigue.** Narrow, expiring phase 3 rules.
10. **Deploy.** The live VM tracks upstream `main`; nothing here is live until the owner updates that checkout
    and restarts the service.

## 6.1 Out of scope

- Any tool that returns a secret value, or reveals a webhook secret to a bot.
- Setting a bot's **own** webhook secret from a tool (stays UI-only), and token issuance or rotation on
  the hub side.
- Changing another bot's permissions, memory, voice, computer or app connections (unchanged).
- OAuth MCP servers; stdio MCP servers (stay admin-only).
- Cross-space or cross-account management.
- Changing how approvals work for humans, or any path where a bot approves as the owner.
- Tailscale Funnel or any public ingress.
- Deploying, restarting the service, or touching the live checkout.

## 7. Testing

- **Unit (core/adapters):** ref parsing; path validation (`..`, absolute, symlink, NUL, oversize,
  trailing newline); fingerprint and constant-time compare, including the under-24-byte case; the
  permission function across the matrix (flag off, target not a child, source not allowing the bot, use
  or origin, other space, run not user-started); `parseMcpServerToolArgs` with literal vs ref
  combinations and `assign_to_self` vs `assign_to_bot_id`.
- **Resolver with a fake SSH transport:** host-key mismatch, timeout, missing file, oversize, remote
  stderr never surfaced.
- **Approval:** card contents (name, slug, origin, target, fingerprint, no value); the stored request is
  what replays; a fingerprint change while pending aborts; "Always allow" not offered; auto-review does
  not skip; a run tainted by channel or webhook content still needs a card.
- **Postgres product tests (testkit, like `bot-secrets.test.ts`):** with a scripted runtime, the admin bot creates
  the server for a Lead; a `BotMcpServer` row exists only for that Lead; the webhook secret verifies as a
  match; the previous secret is replaced atomically; another bot cannot use the server. **Leak test:** put
  a sentinel in the source file and scan messages, thread events, run logs, tool results, audit rows and
  error strings for it and for its base64 and URL-encoded forms.
- **Audit:** each action above writes its event with no value and the expected metadata.
- **Schema and evals:** tool schema tests beside `pi-runtime-tool-schema.test.ts`; a tool-choice eval so
  the admin bot picks `set_child_webhook_secret` instead of asking for a pasted value.
- **Manual, test lane after review (the owner):** point a source at the hub host with a throwaway file; run the
  three-step connection for a throwaway Lead against the hub and confirm the hub accepts the webhook
  signature. Not done from a session.

## 8. Open questions for the owner

1. **Scope of "manage":** is "bots the admin bot created" enough, or do you want to list target Leads per source
   (the plan supports both)? Are the Leads created by the admin bot or by hand?
2. **Source host:** can the Rakazo host reach the hub host over SSH/tailnet? Which account, and can it be a
   dedicated read-only user limited to `<hub-config-dir>/`? Alternative: the hub serves these files
   over an authenticated tailnet endpoint instead of SSH.
3. **Infisical:** do you want the `store` resolver in phase 1, and should hub tokens move there?
4. **Standing approval:** is a card per wiring acceptable, or do you want phase 3 rules? If so, what cap
   and expiry?
5. **Fingerprint:** are 8 hex of SHA-256 (high-entropy values only) acceptable on the card and in audit,
   or match plus length only?
6. **Replace vs fail:** if the Lead already has a webhook secret, or an MCP server of that name, should
   the tool replace after approval (plan default) or refuse?
7. **Reassign:** when moving a server from bot A to B, unassign A automatically, or keep both? Plan
   default: explicit `unassign`.
8. **Ref-only policy:** should a deployment setting force refs and refuse literal `secret` / `headers` in
   `add_mcp_server` for bots with management on?
9. **Audit:** should a read of a source also notify you, or is the audit log enough?
