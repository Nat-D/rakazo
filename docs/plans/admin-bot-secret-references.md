# Plan: let an admin bot wire another bot's MCP server and webhook secret by reference

Status: proposal, for review as a plan. No code in this PR.
Date: 2026-12-01, revised 2026-12-02 after review.
Nothing here is live until the owner deploys.

## 1. Problem

Connecting a Rakazo Lead to the Claude Session Hub takes three steps today:

1. Read the hub agent token and `.webhook-secret` on the hub host
   (`<hub-config-dir>/agent-tokens/<agent>` and `<agent>.webhook-secret`).
2. Create an MCP server (e.g. `session-hub-example-lead`, `https://hub.example.test:8443/mcp`,
   token as auth) and assign it to that Lead only.
3. Set that Lead's webhook signing secret.

The admin bot (the orchestrator bot) cannot do this alone, and an operator has to do steps 2 and 3, because:

- The admin bot's rule is that it never sees secret values, but `add_mcp_server` takes the token as a plain
  `secret` / `headers` argument (`parseMcpServerToolArgs` in `packages/adapters/src/mcp/mcp-server-tool.ts`).
  The value would sit in tool args, the transcript and the model context.
- `request_secret` only accepts a value a human types into a masked card (`docs/bot-secrets.md`).
- `add_mcp_server` can assign only to the caller (`assignToSelf`). `BotMcpServer` rows (unique on
  `botId, serverId`) exist, but no tool writes one for another bot.
- No tool sets another bot's webhook secret. The API has `bots.rotateWebhookSecret` (the server
  generates the value) and `bots.revealWebhookSecret` (`packages/contracts/src/bots/bots-rpc.ts`), both
  UI-only.

How `add_mcp_server` behaves today (`addMcpServerFromTool`, `mcp-server-tool.ts:129-262`), since the plan
changes it:

- During the tool call, with no prior approval, it writes the credential (`secretStore.put`, then a
  `Secret` row of kind `mcp`) and creates the `McpServer` row (owned by the run's user, `enabled: true`).
- Only when `assign_to_self` is set does it post an `mcp_approval` "connect" card in the run's thread,
  in the same transaction. With `assign_to_self: false` there is no card at all.
- Approving the card calls `approveMcpAssignment` (`apps/api/src/routes/mcp.ts:64-115`), which writes a
  `BotMcpServer` row for the bot the card belongs to, i.e. the caller.

Goal: the admin bot does steps 2 and 3 for a Lead it manages, taking the values from a reference, so no
secret value is ever in the bot's context, tool args, logs or transcripts, and nothing is written before
the owner approves.

## 2. Existing pieces (and what each does not do)

| Tool / API | Covers | Gap |
|---|---|---|
| `update_bot` (+`bot_id`) | another bot's name, description, color, notifications; with a card, its settings including team vs dedicated computer (`child-bot-settings.ts:66-69,142-145`) | no MCP, no webhook secret. `docs/fleet-management.md:39-41,75` says it cannot change another bot's computer, which no longer matches the code; this plan does not rely on either |
| `set_child_instructions`, `set_child_bot_model` | child instructions / model; always a card through `prepareFleetRequest` (`run-tool-request.ts`) | pattern to copy for approval |
| `prepareChildBotUpdate` (`child-bot-settings.ts:56`) | checks a child update before the pause and stores the canonical request that replay applies | pattern to copy: the card is what runs |
| `request_secret` | human-typed masked value into the vault | no value-from-reference path |
| `secret_request` | bot asks the backend to inject a vault credential into an HTTP call | HTTP only; never reaches MCP config or the webhook secret |
| `add_mcp_server` | create, plus optional self-assignment card | value as arg; writes before approval; self only |
| `storeBotWebhookKey` (`routine-triggers.ts:202`) | generates 32 random bytes, stores them, swaps `Bot.webhookSecretId` under `FOR UPDATE`, deletes the old row | takes no chosen value |
| `list_fleet` | which bots exist; "created by you" flag from `createdByWhere` (direct `parentBotId`) | none |
| "Manage other bots" bot setting | gate for fleet tools; on by default; re-checked per call; user-started runs only | target scope is the whole Space (`managedBotsWhere`) |

`docs/fleet-management.md` says management tools must not "read, request or change secrets". This plan
is a deliberate, narrow exception: it changes secrets by reference and never returns them.

## 3. Approach

The bot passes **names, never values**. The backend reads the value from an owner-registered source,
shows the owner a card, and writes only after approval.

### 3.1 Secret sources and references

A reference is `{ source, key }`. `source` names an owner-registered **secret source**; `key` is a file
name under that source.

**Ownership.** Every source belongs to exactly one (Space, user) pair, the owner. Only runs started by
that user, in that Space, can use it. Other members of a shared Space can neither see nor use it, and a
source is never deployment-wide. In phase 1 sources come from deployment config (3.8), so only whoever
controls the deployment can create one, and each entry names its owning user and Space. A later
settings page would let a user create sources for themselves only; no one creates a source for another
member.

Each source declares:

- `kind`: `ssh_file` in phase 1. `store` (Infisical, `docs/infisical-secrets.md`) is phase 2.
- For `ssh_file`: host, port, user, a pinned host key, and the path of the private key file (3.6).
- `allowedUses`: any of `mcp_credential`, `webhook_secret`.
- For `mcp_credential`: the allowed destination origins (e.g. `https://hub.example.test:8443`).
- `allowedBots`: the managing bots that may use it. **Empty by default: a new source allows no bot.**
- `allowedTargets`: optional explicit target bot ids (3.4).

`key` validation: a single relative name or `dir/name` from `[A-Za-z0-9._-]`, no `..`, no absolute path,
no NUL. The SFTP server's chroot bounds what can be read (3.6), so the client does no `realpath` check.

### 3.2 Two reads, stated exactly

Each wiring reads the value **twice at most, and never more**:

1. **Preview read**, when the tool call is prepared, **before** the pause. It computes `length` and
   `fingerprint` for the card and the tool result, then drops the value. Nothing is written. It is
   audited as `secret_source.read` with `phase: "preview"`.
2. **Apply read**, once, after the owner approves. That one value is used for both the comparison with
   the card's fingerprint and the write: no second read, so nothing can change between the check and
   the write. If the fingerprint differs from the card's, nothing is written and the bot must ask again.
   Audited with `phase: "apply"`. The same rule holds for the webhook secret and the MCP credential.

A bot that keeps calling and getting denied causes preview reads only. Limits: at most one pending card
per (caller, target, slot) (a new call while one is pending is refused); at most 10 preview reads per
caller bot per hour and 30 per owner per day (refused with `rate_limit.hit`), counted from the
`secret_source.read` events themselves (indexed on type and time), so no new table. Every read is audited,
so repeated reads are visible.

Both reads run in the API/worker process, never in the run's shell and never through the bot's computer.
The value is added to the run's secret filter (`redactSecrets`) as soon as it is read, kept in memory for
the call only, then dropped. Errors are generic ("could not read reference") plus a coded reason; remote
stderr is never forwarded.

### 3.3 Value rules and the inbound check

- **Minimum strength, both uses.** Refuse values shorter than 32 bytes after trimming one trailing
  newline, values with whitespace or non-printable bytes, and values with fewer than 16 distinct bytes.
  Today's generated key is 32 random bytes as base64url (`routine-triggers.ts:215`). A chosen webhook
  secret is also accepted as a bearer token (`hasValidBearerToken`, `apps/api/src/webhooks/webhook.ts:73`),
  so a weak one would also be a weak password. Maximum 16 KiB (the existing secret limit).
- **The inbound check takes the stored value as is.** The URL carries only the bot id
  (`botInboundPath`, `/api/v1/bots/<id>/webhook`), never the key. A delivery passes with either
  `Authorization: Bearer <value>` (whole-string, constant-time compare) or a `webhook-id` /
  `webhook-timestamp` / `webhook-signature` (or `svix-*`) signature: HMAC-SHA256 keyed with the stored
  string's UTF-8 bytes, `v1,<base64>` entries, 5-minute tolerance (`webhook-signature.ts:18-41`). A
  `whsec_` prefix is not stripped or base64-decoded. So an operator-chosen value works only if the hub
  signs with the file's raw string the same way (open question 6). The test lane checks this.
- **Replacing a secret with deliveries in flight.** A delivery verified before the swap commits still
  runs. After the commit, `loadWebhookSecret` reloads and re-checks `Bot.webhookSecretId`
  (`webhook-inbound.ts:202-215`), so deliveries signed with the old value get 401 at once. There is no
  grace period. The same key also signs the bot's Git deliveries (`storeBotWebhookKey` doc comment), so
  those switch at the same moment. Because the new value is the hub's current one, the swap ends a
  mismatch rather than starting one. Any delivery the hub sent between its own rotation and this swap
  was already failing.

### 3.4 Permission model

A bot may use these tools on a target only if all of these hold:

1. "Manage other bots" is on for the caller (the existing switch, checked per call).
2. The run was started by the user (existing rule). In a run that has received a messaging-channel or
   webhook message, every change needs approval and "Always allow" is ignored (existing rule; here
   every change needs a card anyway).
3. The run's user is the source's owner, **and the target bot's user** (`Bot.userId`). This matches
   today's rules: only the creator can issue a webhook secret (`apps/api/src/routes/bots.ts:610-611`),
   and inbound refuses a secret whose `userId` is not the bot's (`webhook-inbound.ts:192-196`).
4. The target is in the caller's **secret-wiring scope**, which is **new and narrower** than fleet
   management. Fleet tools reach every active bot in the Space, whoever created it
   (`docs/fleet-management.md:4-5`, `managedBotsWhere`). Here the target must be either a bot the caller
   created **directly** (`parentBotId = caller`, as `createdByWhere` and `list_fleet` use; not
   grandchildren), or listed in the source's `allowedTargets`. Because "Manage other bots" is on by default,
   including for bots created by bots, transitive scope would let any descendant reach the whole subtree.
   Direct-only stops that.
5. The source lists the caller in `allowedBots`, allows the use, and (for MCP) the endpoint's origin.
6. The target is in the run's Space and not archived; it is not the caller (a bot cannot set its own
   webhook secret; that stays a UI action).

There is no tool that returns a value.

### 3.5 Tools

All are management tools: gated as in 3.4, not given to subagents. Each change goes through the fleet
approval path (`isFleetApprovalTool` / `prepareFleetRequest` in `run-tool-request.ts`), like
`set_child_instructions`.

1. **`add_mcp_server` with refs (phase 1).** New optional args: `assign_to_bot_id`, `secret_ref`, and
   `header_refs` (`{ "Authorization": { source, key, prefix: "Bearer " } }`). Rules:
   - A ref call **must** give `assign_to_bot_id`, and must not give `assign_to_self`, literal `secret` or
     `headers`. Literal calls keep today's behaviour unchanged.
   - Prepare (before the pause): parse args; run `assertSafeRemoteUrl` and
     `assertNoMcpEndpointCredential`; check the origin against the source; check name/slug collisions;
     run the preview read; store the canonical request (name, slug, transport, endpoint, target, slot
     name, source, key, length, fingerprint). **No `Secret`, `McpServer` or `BotMcpServer` row is
     written before approval.**
   - Apply (after Allow): one apply read, compare fingerprints, `secretStore.put`, then **one
     transaction** creating the `Secret` (kind `mcp`), the `McpServer` (owned by the run's user) and the
     `BotMcpServer` row for the target only (3.7).
   - **No `mcp_approval` card is posted** on this path. The fleet card in the caller's thread is the only
     card. The caller (the admin bot) is never assigned the server. Today the `mcp_approval` card would
     assign to the caller, which is exactly wrong here. Since OAuth servers are out of scope, no connect
     step remains after apply.
   - Which credential field the ref fills: `secret_ref` goes to `secret` in the
     `buildMcpCredentialBlob` JSON (sent as `Authorization: Bearer <secret>` unless it already starts with
     `Bearer `, `mcp-connector.ts:1392`); `header_refs` go to `headers[<name>]` as `prefix + value`.
   - The tailnet endpoint: `assertSafeRemoteUrl` (`remote-mcp.ts:623`) refuses private and
     tailnet-internal hosts unless `mcpAllowPrivateEndpoint` (`MCP_ALLOW_PRIVATE_ENDPOINT`) is on.
     A source's allowed origins **do not** relax it. The flag is a deployment prerequisite for a tailnet
     hub, and it applies to every MCP server on the deployment (open question 2).
2. **`set_child_webhook_secret` (phase 1):** `{ bot_id, secret_ref }`. Apply passes the apply-read value
   to **`storeBotWebhookKey`** (`routine-triggers.ts:202`), extended with an optional chosen `value`
   (otherwise it generates 32 random bytes as today), with `replace: true`. It keeps the existing
   `FOR UPDATE` lock, the swap of `Bot.webhookSecretId`, the delete of the previous row, and the
   write-ahead cleanup of a stored-but-unsaved entry. The result is `{ configured: true, length,
   fingerprint }` only.
3. **`assign_mcp_server` (phase 2):** `{ server_id, bot_id, action: "assign" | "unassign" }`. Today any
   bot in the Space can be given a member's own servers (`apps/api/src/routes/mcp.ts:128`), so an
   unrestricted tool would let the admin bot hand the owner's mail or code-host servers to a Lead.
   Limits: only servers created through a source (a new nullable `McpServer.sourceName` column, set by
   ref-based `add_mcp_server`) whose source still lists the caller in `allowedBots` and allows the
   target. Target scope as in 3.4. Always a card showing server name, endpoint origin, source and target.
   It never touches the credential.
4. **`verify_secret_ref` (phase 2):** `{ ref, against: { bot_webhook: bot_id } | { mcp_server:
   server_id } }` returns `{ match, length }`. It compares the ref's value against the bot's webhook secret
   or, for MCP, the slot the server was created from (`secret` or `headers[<name>]` after prefix,
   recorded on the server row with `sourceName`). Comparison is constant-time and server-side. It is a read,
   so it needs no card, but it is a value oracle unless limited. Only refs from a source that allows the
   caller and that use, only targets in scope, only servers created through that same source, at most
   10 calls per caller bot per hour, and each one audited as `secret_source.read` with
   `phase: "verify"` and the match outcome.

### 3.6 The `ssh_file` transport

- **Client:** the `ssh2` npm package (pure JavaScript, maintained, has an SFTP client and a host-key
  verifier hook). It is loaded with dynamic `import()` only when an `ssh_file` source is configured, so
  worker images need no `openssh-client` and nothing new in `infra/compose/Dockerfile`. No `ssh` binary
  is spawned. The repo has no SSH client today, so this is a new dependency (open question 1).
- **No shell anywhere:** reads use the SFTP subsystem only (`open`, `fstat`, `read`), never `exec`. On the
  hub host the account is limited with `Match User <reader>` → `ForceCommand internal-sftp -R`,
  `ChrootDirectory` at a root-owned directory that holds only (a read-only bind mount of) the token
  directory, and no TTY or forwarding. The chroot, not a client `realpath`, bounds symlinks, so there is no
  check-then-read race. The client refuses non-regular files and sizes over the cap (by `fstat` on the open
  handle).
- **Host key:** pinned per source (SHA-256 fingerprint). A mismatch refuses the read with no
  trust-on-first-use or automatic update. It is audited with `outcome: "host_key_mismatch"`, and the owner
  updates the pin in config after checking the change.
- **Key and rotation:** a dedicated ed25519 key per source, generated by the owner. Phase 1 reads it from
  a file named in deployment config, readable only by the API/worker user. The owner rotates it: add the
  new public key on the hub, switch the config path, restart, remove the old key. Rotation is manual and
  documented, with no automatic expiry.
- **Isolation from other tools:** the key is not a vault item (`agentSecrets`), not a command variable,
  never mounted into or sent to a bot computer, and never reachable through `secret_request` or
  `request_secret`. Only the resolver module reads it.
- **Limits:** 10 s connect-and-read timeout, 16 KiB cap, one connection per read, closed after.

Alternative (open question 2): the hub serves these files over an authenticated HTTPS endpoint on the
tailnet (Tailscale Serve). That would need a new `http_file` kind, a bearer token for the reader (itself
a secret to manage) and the private-endpoint flag. It is not chosen for phase 1 because SFTP with
`ForceCommand` needs no new hub service.

### 3.7 Failure handling

- **All or nothing.** MCP apply writes the three rows in one transaction. The `secretStore.put` before it
  is covered by the store's existing write-ahead cleanup if the transaction fails. The webhook apply is
  one `storeBotWebhookKey` transaction.
- **Idempotent retry.** If apply finds a server of the run's user with the same slug and endpoint,
  already assigned to the target, whose stored slot equals the apply-read value, it returns success
  without writing. Phase 1 needs no new column for this. Any other collision is refused, and nothing is replaced. If the target's
  current webhook secret equals the apply-read value, `set_child_webhook_secret` returns success without
  rotating.
- **Two tools, two cards.** Wiring a Lead is two calls. If one succeeds and the other is denied or fails,
  the state is visible on the Lead and each call can be retried on its own.
- **Source removed or narrowed while a card is pending.** Apply re-resolves the source by name from
  current config. If the source is missing, or no longer allows the caller, use, origin or target, apply
  writes nothing, marks the card failed with a generic reason, and audits `secret_ref.refused`.

### 3.8 Configuration, kill switch and rollback

- Phase 1 sources come from a JSON file named by `SECRET_SOURCES_FILE`, read by the API and worker at
  start, with schema validation; an invalid file disables the feature and logs why. No settings page in
  phase 1.
- **Kill switch:** without the variable, the ref arguments and new tools are not offered and any
  ref call is refused. Pending ref cards fail at apply (3.7). Unset and restart to turn it off.
- **Rollback:** phase 1 adds no table or column. Rows it created are ordinary `Secret`, `McpServer`
  and `BotMcpServer` rows the owner manages in the UI, so reverting the code leaves working servers and
  secrets behind. Phase 2's `McpServer.sourceName` is an additive nullable column.

### 3.9 Approvals

Every change gets **a card every time, allow/deny only, with no "Always allow" and no auto-review skip**,
as for `set_child_instructions`. The card is posted in the caller's thread and resolved before the pause:

- MCP: name, slug, transport, endpoint (origin highlighted), target bot name, the header or `secret` slot
  **name**, source and key, length, fingerprint. The stored canonical request is what apply runs.
- Webhook: target bot name, source and key, length, fingerprint, and whether it replaces an existing
  secret.
- Fingerprint: the first 8 hex characters of `SHA-256(value)`. All accepted values are at least 32 bytes
  (3.3), so there is no short-value case. The owner can reproduce it on the hub host
  (`sha256sum <file> | cut -c1-8`; the file's trailing newline must be trimmed first, which the card notes).

Standing approval (phase 3, optional): owner-only per-source rules with a daily cap and an expiry. These
never cover new sources, widened origins, targets out of scope, or runs that received outside content. A
bot never approves as the owner.

### 3.10 Audit logging

Uses the existing security event log (`security_events`; `type` is a string column, so no migration).

- **Contract change:** add `secret_source.read`, `secret_ref.refused`, `bot.mcp_server.assigned`,
  `bot.mcp_server.unassigned` to `SECURITY_EVENT_TYPES` (`packages/contracts/src/account/security-events.ts:4-39`).
  There is no `tool.call` type and this plan does not add one.
- **Where they are recorded:** tool-originated events call `recordSecurityEvent` from adapters directly,
  as `approval.decided` does (`packages/db/src/threads/thread-ask.ts:599`). They do not go through the RPC
  procedure map in `apps/api/src/auth/security-audit.ts`, which only covers user-called procedures.
- **Acting bot:** metadata is flat and has no actor-bot field. `userId` and `spaceId` are the run's user
  and Space, and metadata carries `actorBotId`, `runId`, `targetBotId`. Metadata keys must avoid the
  content-key filter (`CONTENT_KEY`, `packages/db/src/account/security-events.ts:55`, which drops keys
  containing e.g. `secret` or `token`), with at most 16 keys. So the names are `sourceName`, `refKey`,
  `slotName`, `length`, `fingerprint`, `phase`, `outcome`, `reason`, `serverId`.
- Events:
  - `secret_source.read`: every preview, apply and verify read (outcome, reason code, bytes), to match the
    owner's host logs.
  - `credential.created` (`kind: "mcp"`) and `credential.changed` (`kind: "webhook"`) on apply, with
    `via: "ref"`.
  - `bot.mcp_server.assigned` / `.unassigned` when a `BotMcpServer` row is written or removed by a tool.
  - `secret_ref.refused`: rule denials (scope, origin, source, strength, rate limit, source gone).
  - `approval.decided`, unchanged.

## 4. Alternatives rejected

| Alternative | Why not |
|---|---|
| `add_mcp_server` takes any file or SSH path from the bot | Exfiltration: the bot picks both the path and the destination. The registry removes both choices. |
| The admin bot reads the files with its computer's shell and passes the value as an arg | The value enters context and transcripts. |
| Give the admin bot a command variable and script it | Command variables are readable by the bot's shell (`docs/bot-secrets.md`), and no API sets a chosen webhook secret anyway. |
| Extend `request_secret` to accept a ref | Vault items are injected into HTTP calls by `secret_request`; MCP credentials and webhook secrets live elsewhere. |
| Add these fields to `update_bot` | Its profile edits need no card; separate tools always require one. |
| Let the bot generate the secret (`rotateWebhookSecret`) | The hub already holds its secret; Rakazo must be set to that value. |
| SSH `exec` of `cat` with argv quoting | The remote login shell parses the joined command, so quoting is not a boundary; SFTP with `ForceCommand internal-sftp` has no shell. |
| Spawn the system `ssh`/`sftp` binary | Needs `openssh-client` in every worker image and parsing its output; `ssh2` does the same in-process. |
| Hub serves files over a tailnet HTTPS endpoint | Viable (3.6); needs a new hub service and another bearer token. Not phase 1. |
| One hub-specific `connect_hub_agent` tool | The ref mechanism covers it and other services. |
| Keep an operator doing steps 2 and 3 | Works, but keeps a human copy-pasting secrets. |

## 5. Steps (smallest change first)

Phase 1: webhook secret and MCP-by-ref for `ssh_file` sources, deployment config, a card every time.
No migration and no settings page.

1. Contracts: `SecretRef`, `SecretSourceConfig` schema, tool argument schemas; the four new
   `SECURITY_EVENT_TYPES` (`packages/contracts/src/account/security-events.ts`).
2. Core: key validation, value-strength check, fingerprint helper, constant-time compare.
3. Adapters: `SECRET_SOURCES_FILE` loading; the `ssh_file` resolver on `ssh2` SFTP (dynamic import,
   pinned host key, timeout, size cap); one permission function (3.4) shared by both tools; preview/apply
   wiring through `prepareFleetRequest` and the fleet card; `add_mcp_server` ref path beside
   `addMcpServerFromTool` (no write before approval, one transaction, no `mcp_approval` card);
   `storeBotWebhookKey` gains an optional chosen value; audit events (3.10); rate limits (3.2).
4. Docs: `docs/fleet-management.md` (the exception, the narrower scope, and the existing computer
   mismatch noted in section 2), `docs/bot-secrets.md`, `docs/self-host-audit-log.md`, and a self-host
   note on the hub-side `sshd` `Match` block.

Phase 2: `assign_mcp_server` and `verify_secret_ref` with the additive `McpServer.sourceName` column;
the `store` (Infisical) resolver; a settings page for a user's own sources.
Phase 3: optional standing-approval rules on sources (3.9).

## 6. Risks and containment

1. **Value leaks into context or logs.** There are two reads (3.2): the preview read happens before
   approval and exposes only length and fingerprint, and the apply read happens after it. Both run
   in-process and are filtered at once. Arguments hold only refs, errors are generic, and audit holds
   no values. Preview reads by a bot that calls repeatedly and is denied are rate-limited and audited.
   The leak test (section 7) covers both reads and denied cards.
2. **A token is sent to an attacker's endpoint.** The source binds origins. `assertSafeRemoteUrl` and
   `assertNoMcpEndpointCredential` still apply, and the origin is on the card.
3. **Path escape on the host.** SFTP-only account in a chroot holding only the token directory; no shell.
4. **Prompt-injected bot wires the wrong thing.** User-started runs only; a card every time; target,
   endpoint and fingerprint on the card.
5. **Confused deputy.** Direct-children or listed targets only, same user as the run, never self.
   `assign_mcp_server` is limited to source-created servers (phase 2).
6. **Value changes between card and apply.** One apply read, compared then written; a mismatch aborts.
7. **A new secret-reading capability in the backend.** Only owner-registered sources; sources allow no bot
   by default; the SSH key is never reachable by bots; every read is audited; kill switch (3.8).
8. **Weak chosen secret.** Values under 32 bytes or with low variety are refused (3.3).
9. **Deploy.** The live VM tracks upstream `main`; nothing here is live until the owner updates that
   checkout and restarts the service.

## 6.1 Out of scope

- Any tool that returns a secret value, or reveals a webhook secret to a bot.
- Setting a bot's own webhook secret from a tool, and token issuance or rotation on the hub side.
- Changing another bot's permissions, memory, voice or app connections.
- OAuth MCP servers; stdio MCP servers (stay admin-only).
- Cross-space or cross-account management, and sources shared between members.
- Changing how approvals work for humans, or any path where a bot approves as the owner.
- Tailscale Funnel or any public ingress.
- Deploying, restarting the service, or touching the live checkout.

## 7. Testing

- **Unit:** key validation (`..`, absolute, NUL, bad characters); value strength (31 bytes refused,
  32 accepted, whitespace refused, low variety refused, trailing newline trimmed once); fingerprint and
  constant-time compare; the permission function across the matrix (flag off, grandchild refused,
  child of another bot refused, listed target allowed, other user's bot refused, self refused, source
  allowing no bots, wrong use or origin, run not user-started); `parseMcpServerToolArgs` with literal vs
  ref and `assign_to_self` vs `assign_to_bot_id`; config file validation and the kill switch.
- **Resolver with a fake SFTP server:** host-key mismatch, timeout, missing file, non-regular file,
  oversize, no `exec` ever requested, stderr never surfaced.
- **Approval:** card contents with no value; no `Secret`, `McpServer` or `BotMcpServer` row before Allow;
  no `mcp_approval` card on the ref path and the caller never assigned; the stored request is what applies;
  a value change while pending aborts; a source removed or narrowed while pending refuses; "Always allow"
  not offered; auto-review does not skip.
- **Postgres product tests (testkit, like `bot-secrets.test.ts`):** with a scripted runtime, the admin bot
  creates the server for its child Lead; a `BotMcpServer` row exists only for that Lead; a forced failure
  in the transaction leaves no rows; a retried apply is a no-op; the webhook secret is replaced through
  `storeBotWebhookKey`, a signed delivery with the new value is accepted, and one with the old value
  gets 401. **Leak test:** put a sentinel in the source file and run allow, deny and repeated-deny paths;
  scan messages, thread events, run logs, tool results, audit rows and error strings for it and its base64
  and URL-encoded forms.
- **Audit:** each event in 3.10 is written with the acting bot id, no value, and metadata keys that
  survive `CONTENT_KEY`.
- **Schema and evals:** tool schema tests beside `pi-runtime-tool-schema.test.ts`; a tool-choice eval so
  the admin bot uses refs instead of asking for a pasted value.
- **Manual, test lane after review (the owner):** a throwaway source pointing at the hub host with a
  throwaway file, `MCP_ALLOW_PRIVATE_ENDPOINT` on, and wiring of a throwaway Lead; confirm the hub's signed
  delivery is accepted. Not done from a session.

## 8. Open questions for the owner

1. **New dependency:** is adding `ssh2` (dynamically loaded, only with an `ssh_file` source) acceptable?
2. **Source host:** can the Rakazo host reach the hub host over the tailnet with a dedicated SFTP-only,
   chrooted, read-only account? Or would you rather the hub serve the files over a tailnet HTTPS endpoint?
   Either way a tailnet hub needs `MCP_ALLOW_PRIVATE_ENDPOINT=true`, which allows private endpoints for
   every MCP server on the deployment. Is that acceptable?
3. **Scope:** are the Leads created directly by the admin bot, or by hand (then listed per source in
   `allowedTargets`)? Are you the user of both the admin bot and the Leads?
4. **Infisical:** do you want the `store` resolver earlier than phase 2, and should hub tokens move there?
5. **Standing approval:** is a card per wiring acceptable, or do you want phase 3 rules (cap, expiry)?
6. **Hub secret format:** is each hub token and `.webhook-secret` at least 32 printable bytes, and does
   the hub sign with the raw file string as the HMAC key (no `whsec_` decoding) using the `webhook-*`
   headers?
7. **Replace vs refuse:** the plan replaces an existing webhook secret after approval but refuses an MCP
   server name collision. Is that right?
8. **Ref-only policy:** should the deployment refuse literal `secret` / `headers` in `add_mcp_server`
   for bots with management on?
9. **Audit:** should a source read also notify you, or is the audit log enough?

## Changes since review

- `add_mcp_server` described as it is (writes before approval; card only with `assign_to_self`, which
  assigns to the caller). The ref path now writes nothing before approval, uses the fleet card in the
  caller's thread, posts no `mcp_approval` card, and assigns only the target (3.5).
- Two reads are stated explicitly, with the preview read audited, rate-limited and covered by the leak test.
  One apply read serves both the comparison and the write (3.2).
- `assign_mcp_server` is moved to phase 2 and limited to source-created servers, with a card (3.5).
- SSH: `ssh2` SFTP only, `ForceCommand internal-sftp` plus chroot, a pinned host key with no auto-update,
  owner-rotated key isolated from tools, and the tailnet HTTPS alternative (3.6).
- Webhook values must be at least 32 bytes, with no short-value fingerprint case. The inbound check is
  confirmed to take the raw value, and in-flight behaviour on replacement is described (3.3).
- Sources are per (Space, user), allow no bots by default, and the run's user must be the target's user.
  Scope is direct children only, which is new and narrower than fleet scope (3.1, 3.4).
- Section 2 fixed. `update_bot` does switch a child's computer mode in code, contrary to
  `docs/fleet-management.md`; this is noted rather than relied on.
- The webhook write goes through `storeBotWebhookKey`. `verify_secret_ref` is specified (slot, no card,
  limits, audit) and moved to phase 2.
- The private-endpoint flag is a prerequisite, not relaxed by origins.
- Audit: named contract change, no `tool.call`, `actorBotId` in flat metadata, events recorded from
  adapters, key names that survive the content filter (3.10).
- Added a kill switch, rollback notes, all-or-nothing writes, idempotent retry, and source removal
  while pending (3.7, 3.8).
- Phase 1 is shrunk to webhook plus MCP-by-ref, one source kind, deployment config, and no migration.
