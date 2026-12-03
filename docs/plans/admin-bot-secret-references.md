# Plan: let an admin bot wire another bot's MCP server and webhook secret by reference

Status: accepted. The owner answered section 8 on 2026-12-02; phase 1 is being built.
Date: 2026-12-01, revised 2026-12-02 after two rounds of review and the owner's decisions.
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

| Tool / API                                           | Covers                                                                                                                                                        | Gap                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update_bot` (+`bot_id`)                             | another bot's name, description, color, notifications; with a card, its settings including team vs dedicated computer (`child-bot-settings.ts:66-69,142-145`) | no MCP, no webhook secret. `docs/fleet-management.md:39-41,75` says it cannot change another bot's computer, which no longer matches the code; this plan does not rely on either                                                                                                                                                                                                                                                             |
| `set_child_instructions`, `set_child_bot_model`      | child instructions / model, prepared by `prepareFleetRequest` (`packages/adapters/src/tools/fleet-tools.ts:116`)                                              | **not** a card every time: `set_child_instructions` is in `EXPLICIT_APPROVAL_BUILTIN_TOOLS` (a card in Ask and Auto, no "Always allow"), `set_child_bot_model` only in `APPROVAL_REQUIRED_BUILTIN_TOOLS`, so an "Always allow" rule or Auto review can pass it (`packages/core/src/runs/action-approval.ts:77-109`). In Never ask, `planActionGate` allows both with no card (`action-approval.ts:790`, before the `mandatory` check on 791) |
| `prepareChildBotUpdate` (`child-bot-settings.ts:56`) | checks a child update before the pause and stores the canonical request that replay applies                                                                   | pattern to copy: the card is what runs                                                                                                                                                                                                                                                                                                                                                                                                       |
| `request_secret`                                     | human-typed masked value into the vault                                                                                                                       | no value-from-reference path                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `secret_request`                                     | bot asks the backend to inject a vault credential into an HTTP call                                                                                           | HTTP only; never reaches MCP config or the webhook secret                                                                                                                                                                                                                                                                                                                                                                                    |
| `add_mcp_server`                                     | create, plus optional self-assignment card                                                                                                                    | value as arg; writes before approval; self only                                                                                                                                                                                                                                                                                                                                                                                              |
| `storeBotWebhookKey` (`routine-triggers.ts:202`)     | generates 32 random bytes, stores them, swaps `Bot.webhookSecretId` under `FOR UPDATE`, deletes the old row                                                   | takes no chosen value                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `list_fleet`                                         | which bots exist; "created by you" flag from `createdByWhere` (direct `parentBotId`)                                                                          | none                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| "Manage other bots" bot setting                      | gate for fleet tools; on by default; re-checked per call                                                                                                      | target scope is the whole Space (`managedBotsWhere`); fleet tools are also offered in runs nobody watches (routine, webhook, bot message, spawn, ticket), whose writes wait on an expiring card (`run-tool-selection.ts:236-238`)                                                                                                                                                                                                            |
| Fleet approval path                                  | `isFleetApprovalTool` / `prepareFleetRequest` (`fleet-tools.ts:74,116`), called from `run-tool-request.ts:580`                                                | keyed on tool name: only names in `FLEET_WRITE_TOOL_NAMES` (`packages/contracts/src/bots/builtin-tools.ts:4-16`) take it. `add_mcp_server` is not one                                                                                                                                                                                                                                                                                        |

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
`secret_source.read` rows themselves (indexed on type and time), so no new table.

**Audit and the limit fail closed.** `recordSecurityEvent` never throws: a failed insert is only logged
(`packages/db/src/account/security-events.ts:90-98`). Used as is, a database error would let a read
happen unlogged and uncounted. So every read (preview, apply, and phase 2 verify) is preceded by a new
`claimSecretRead` in `packages/db` that, in one transaction: takes `pg_advisory_xact_lock` on the owner's
user id (so two concurrent calls cannot both pass the count), counts the owner's and the caller bot's
`secret_source.read` rows in the windows (preview only), refuses if over, and inserts the
`secret_source.read` row with `outcome: "started"`. It throws on any error. Only after it commits does the
resolver open the SFTP connection. If it throws, the call is refused with the coded reason
`audit_unavailable` and nothing is read. The result of the read (`ok`, `failed`, `host_key_mismatch`) is
then recorded with the ordinary `recordSecurityEvent`; that one may fail open, because the read was
already counted and logged. `claimSecretRead` writes the same row shape and calls the same logger and
audit forwarding as `recordSecurityEvent`.

**Checks before any read.** The order on prepare and on apply is fixed: (1) refuse helper calls (3.4,
rule 7); (2) kill switch; (3) every rule in 3.4, source resolution, use, origin and target; (4) for MCP,
`assertSafeRemoteUrl` and `assertNoMcpEndpointCredential`, and name/slug collisions; (5) the pending-card
check; (6) `claimSecretRead`; (7) only then the SFTP read. No refusal in steps 1 to 6 opens a connection to
the source host.

Both reads run in the API/worker process, never in the run's shell and never through the bot's computer.
The value is added to the run's secret filter (`redactSecrets`) as soon as it is read, kept in memory for
the call only, then dropped. Errors are generic ("could not read reference") plus a coded reason; remote
stderr is never forwarded.

### 3.3 Value rules and the inbound check

- **Minimum strength, both uses.** Refuse values shorter than 32 bytes after trimming one trailing
  newline, values with whitespace or non-printable bytes, and values with fewer than 16 distinct bytes.
  Some hub `.webhook-secret` files are 22 bytes today; they are refused with a reason that says the
  secret must first be rotated to a longer one where it was issued (decision 6). Rotating them is a
  separate operator step.
  Today's generated key is 32 random bytes as base64url (`routine-triggers.ts:215`). A chosen webhook
  secret is also accepted as a bearer token (`hasValidBearerToken`, `apps/api/src/webhooks/webhook.ts:73`),
  so a weak one would also be a weak password. Maximum 16 KiB (the existing secret limit).
- **Strength first, then fingerprint.** The strength check runs on the preview read before anything is
  derived from the value. A value that fails it is refused with a coded reason only (`too_short`,
  `bad_bytes`, `low_variety`, `too_large`): no length, no fingerprint, nothing else. The 8-hex fingerprint
  (3.9) and the length go to the card **and to the bot's tool result**, and they are only ever computed for
  values that passed, i.e. at least 32 bytes with at least 16 distinct bytes, so 32 bits of SHA-256 do not
  help guess the value.
- **The inbound check takes the stored value as is.** The URL carries only the bot id
  (`botInboundPath`, `/api/v1/bots/<id>/webhook`), never the key. A delivery passes with either
  `Authorization: Bearer <value>` (whole-string, constant-time compare) or a `webhook-id` /
  `webhook-timestamp` / `webhook-signature` (or `svix-*`) signature: HMAC-SHA256 keyed with the stored
  string's UTF-8 bytes, `v1,<base64>` entries, 5-minute tolerance (`webhook-signature.ts:18-41`). A
  `whsec_` prefix is not stripped or base64-decoded. The owner confirmed the hub signs exactly this
  way, with the raw file string as the key (section 8, decision 6). The test lane checks this.
- **Replacing a secret with deliveries in flight.** A delivery verified before the swap commits still
  runs. After the commit, `loadWebhookSecret` reloads and re-checks `Bot.webhookSecretId`
  (`webhook-inbound.ts:202-215`), so deliveries signed with the old value get 401 at once. There is no
  grace period. Because the new value is the hub's current one, the swap ends a mismatch with the hub
  rather than starting one.
- **The same key signs Git deliveries.** `Bot.webhookSecretId` is one key for both the webhook path and
  the Git path (`botInboundPath(id, "webhook" | "github")`, `packages/contracts/src/routines/routine.ts:153`;
  `storeBotWebhookKey` doc comment, `routine-triggers.ts:196-200`). Replacing it with the hub's value makes
  every Git delivery signed with the old key fail at once, and the Git host's webhook must be changed to
  the new value by hand. So the card warns: "This key also signs <bot>'s Git deliveries. They will be
  refused until the Git webhook uses the new key." It is shown whenever the target already has a key
  (whether a Git webhook uses it is not recorded). The bot's tool result carries the same warning so it
  can tell the owner. **If the target has any routine with a Git trigger (`on.git`) and already has a
  key, the tool refuses instead of replacing it**, at prepare and again at apply (decision 11). A Lead
  that receives both the hub and Git deliveries cannot have two keys; that is out of scope (6.1).

### 3.4 Permission model

A bot may use these tools on a target only if all of these hold:

1. "Manage other bots" is on for the caller (the existing switch, checked per call).
2. A person is there to answer: the run is owner-started (`isOwnerStartedRun`,
   `action-approval.ts:242`) **and** its card does not expire (`!approvalCardExpires(trigger)`), so
   routines are excluded even though `isOwnerStartedRun` counts them. This is **narrower than fleet
   tools**, which are also offered in unattended runs (`run-tool-selection.ts:236-238`). The new tools are
   not offered otherwise, and refused if called anyway.
3. The run's user is the source's owner, **and the target bot's user** (`Bot.userId`). This matches
   today's rules: only the creator can issue a webhook secret (`apps/api/src/routes/bots.ts:610-611`),
   and inbound refuses a secret whose `userId` is not the bot's (`webhook-inbound.ts:192-196`).
4. The target is in the caller's **secret-wiring scope**, which is **new and narrower** than fleet
   management. Fleet tools reach every active bot in the Space, whoever created it
   (`docs/fleet-management.md:4-5`, `managedBotsWhere`). Here the target must be either a bot the caller
   created **directly** (`parentBotId = caller`, as `createdByWhere` and `list_fleet` use; not
   grandchildren), or listed in the source's `allowedTargets`. The owner created the Leads by hand, so
   they are listed per source in `allowedTargets` (decision 3); the direct-children rule stays.
   Because "Manage other bots" is on by default,
   including for bots created by bots, transitive scope would let any descendant reach the whole subtree.
   Direct-only stops that.
5. The source lists the caller in `allowedBots`, allows the use, and (for MCP) the endpoint's origin.
6. The target is in the run's Space and not archived; it is not the caller (a bot cannot set its own
   webhook secret; that stays a UI action).
7. **Not a helper.** A call from a helper is refused before anything else (3.2, step 1), in both places a
   helper can run: a `run_subagent` call inside the run (`isSubagentToolExecution(executionId)`,
   `packages/adapters/src/runs/lifecycle/run-effects.ts:143`, as `run-tool-request.ts:445` does for the
   user's computer), and a background helper run (the tools go in `SUBAGENT_HIDDEN_TOOLS`,
   `run-tool-selection.ts:116`, which `run-tools.ts:257-260` also enforces for emitted names).

There is no tool that returns a value.

### 3.5 Tools

All are management tools, gated as in 3.4. The changing tools are **new tool names** added to
`FLEET_TOOL_NAMES`, so `isFleetApprovalTool` / `prepareFleetRequest` (`fleet-tools.ts:74,116`) prepare
them and the stored canonical request is what replays after Allow. `add_mcp_server` is **not** extended:
it is not a fleet tool, its approval keys on the name `add_mcp_server`, and any rule or Auto setting the
owner has for literal calls would then cover ref calls too. Its one change (decision 8): a bot with
"Manage other bots" on is refused when it passes a literal `secret` or `headers`, and pointed to the ref
tool. Bots with management off, and calls with no credential, behave as today; the RPC contract is
unchanged.

1. **`wire_child_mcp_server` (phase 1).** `{ bot_id, name, endpoint, transport, secret_ref?,
   header_refs? }`, with `header_refs` as `{ "Authorization": { source, key, prefix: "Bearer " } }`.
   Exactly one of `secret_ref` / `header_refs` is required. There are no literal `secret` or `headers`
   arguments and no `assign_to_self`. Rules:
   - Prepare (before the pause, in the order of 3.2): parse args; run `assertSafeRemoteUrl` and
     `assertNoMcpEndpointCredential`; check the origin against the source; check name/slug collisions;
     run the preview read; store the canonical request (name, slug, transport, endpoint, target, slot
     name, source, key, length, fingerprint). **No `Secret`, `McpServer` or `BotMcpServer` row is
     written before approval.**
   - Apply (after Allow): one apply read, compare fingerprints, `secretStore.put`, then **one
     transaction** creating the `Secret` (kind `mcp`), the `McpServer` (owned by the run's user) and the
     `BotMcpServer` row for the target only (3.7).
   - Apply reuses the row-building pieces of `addMcpServerFromTool` (`mcp-server-tool.ts:129-262`) but
     not its control flow, which writes before any card.
   - **No `mcp_approval` card is posted** on this path. The fleet card in the caller's thread is the only
     card. The caller (the admin bot) is never assigned the server. Today the `mcp_approval` card would
     assign to the caller, which is exactly wrong here. Since OAuth servers are out of scope, no connect
     step remains after apply.
   - Which credential field the ref fills: `secret_ref` goes to `secret` in the
     `buildMcpCredentialBlob` JSON (sent as `Authorization: Bearer <secret>` unless it already starts with
     `Bearer `, `mcp-connector.ts:1392`); `header_refs` go to `headers[<name>]` as `prefix + value`.
   - The tailnet endpoint: `assertSafeRemoteUrl` (`packages/adapters/src/mcp/remote-mcp.ts:594`) refuses private and
     tailnet-internal hosts unless `mcpAllowPrivateEndpoint` (`MCP_ALLOW_PRIVATE_ENDPOINT`) is on.
     A source's allowed origins **do not** relax it. The flag is a deployment prerequisite for a tailnet
     hub, and it applies to every MCP server on the deployment; the owner accepted that for this
     tailnet-only deployment (decision 2). Setting it is a deploy step, not code.
2. **`set_child_webhook_secret` (phase 1):** `{ bot_id, secret_ref }`. Apply passes the apply-read value
   to **`storeBotWebhookKey`** (`routine-triggers.ts:202`), extended with an optional chosen `value`
   (otherwise it generates 32 random bytes as today), with `replace: true`. It keeps the existing
   `FOR UPDATE` lock, the swap of `Bot.webhookSecretId`, the delete of the previous row, and the
   write-ahead cleanup of a stored-but-unsaved entry. The result is `{ configured: true, length,
   fingerprint }` plus the Git warning when it replaced a key (3.3). The RPC procedures are unchanged:
   `rotateWebhookSecret` still generates the value and returns `webhookConfigured: true`, and
   `revealWebhookSecret` still returns the stored value to its creator.
3. **`assign_mcp_server` (phase 2):** `{ server_id, bot_id, action: "assign" | "unassign" }`. Today any
   bot in the Space can be given a member's own servers (`apps/api/src/routes/mcp.ts:128`), so an
   unrestricted tool would let the admin bot hand the owner's mail or code-host servers to a Lead.
   Limits: only servers created through a source (a new nullable `McpServer.sourceName` column, set by
   `wire_child_mcp_server`) whose source still lists the caller in `allowedBots` and allows the
   target. Target scope as in 3.4. A card in every mode (3.9) showing server name, endpoint origin,
   source and target. It never touches the credential.
4. **`verify_secret_ref` (phase 2):** `{ ref, against: { bot_webhook: bot_id } | { mcp_server:
   server_id } }` returns `{ match, length }`. It compares the ref's value against the bot's webhook secret
   or, for MCP, the slot the server was created from (`secret` or `headers[<name>]` after prefix,
   recorded on the server row with `sourceName`). Comparison is constant-time and server-side. It is a read,
   so it needs no card, but it is a value oracle unless limited. Only refs from a source that allows the
   caller and that use, only targets in scope, only servers created through that same source, at most
   10 calls per caller bot per hour, and each one goes through `claimSecretRead` (3.2) with
   `phase: "verify"`, then records the match outcome.

### 3.6 The `ssh_file` transport

- **Client:** the `ssh2` npm package (pure JavaScript, maintained, has an SFTP client and a host-key
  verifier hook). It is loaded with dynamic `import()` only when an `ssh_file` source is configured, so
  worker images need no `openssh-client` and nothing new in `infra/compose/Dockerfile`. No `ssh` binary
  is spawned. The repo has no SSH client today, so this is a new dependency; the owner accepted it
  (decision 1).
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

Chosen (decision 2): a dedicated SFTP-only, chrooted, read-only account on the hub host
(`ForceCommand internal-sftp -R`, pinned host key). The rejected alternative was a new hub HTTPS
service on the tailnet, which would need a new `http_file` kind and another bearer token. Creating the
account is a host step the operator does with the owner's OK; the code never does it.

### 3.6a The `local_file` source

`{ kind: "local_file", directory }` reads from a directory on the API and worker host, with no SSH. The
directory must be an absolute path; a group- or world-writable directory loads with a warning
(`secret_sources.directory_writable`), not a failure. Allowed uses, origins, bots, targets, the card every
time and the value-strength check are the same as for `ssh_file`.

- The key is joined to the directory only after the usual key validation. The joined path is resolved
  with `realpath`; anything that lands outside the directory, through `..`, an absolute key or a symlink
  (either direction), is refused as `not_found`.
- The file is opened with `O_NOFOLLOW` (and `O_NONBLOCK`, so a FIFO cannot hang the open), then checked with
  `fstat` on that descriptor: regular files only (`not_regular`), at most 16 KiB (`too_large`). The bytes
  are read from that descriptor only, within the 10 s limit and the caller's `AbortSignal` (`timeout`).
- Failures are the existing codes. Neither paths nor contents are logged or returned.
- Unlike the SFTP chroot, this check is made by the process. `O_NOFOLLOW` covers the last path component;
  the directory should be writable only by its owner (hence the warning) so nobody can swap a parent
  component between the `realpath` and the open.

### 3.7 Failure handling

- **All or nothing.** MCP apply writes the three rows in one transaction. The `secretStore.put` before it
  is covered by the store's existing write-ahead cleanup if the transaction fails. The webhook apply is
  one `storeBotWebhookKey` transaction.
- **Idempotent retry.** If apply finds a server of the run's user with the same slug and endpoint,
  already assigned to the target, whose stored slot equals the apply-read value, it returns success
  without writing. Phase 1 needs no new column for this. Any other collision is refused, and nothing is
  replaced. If the target's current webhook secret equals the apply-read value, `set_child_webhook_secret`
  returns success without rotating.
- **That comparison is a backend-only read of the stored credential.** It decrypts the stored MCP
  credential blob or the target's webhook `Secret` row with `secretStore.load` in the API/worker process,
  scoped to the run's user and Space and `kind` as `revealWebhookSecret` does (`apps/api/src/routes/bots.ts:631-650`).
  The loaded value goes into the run's secret filter at once, is compared in constant time, and is
  dropped. It never reaches the tool result, the card, an error string, a log or an audit row; the audit
  row says only `outcome: "already_set"`. A test holds this (section 7).
- **Two tools, two cards.** Wiring a Lead is two calls. If one succeeds and the other is denied or fails,
  the state is visible on the Lead and each call can be retried on its own.
- **Source removed or narrowed while a card is pending.** Apply re-resolves the source by name from
  current config and runs every check in 3.2 again. If the feature is off, the source is missing, or it
  no longer allows the caller, use, origin or target, apply writes nothing and reads nothing, and audits
  `secret_ref.refused`.
- **The card shows why apply failed.** A card that fails at apply is marked failed with a short reason
  from a fixed list, never a value or remote output: "Secret references are turned off on this server",
  "The source no longer allows this", "The value changed since you approved", "Could not read the
  reference", "The audit log could not be written". The bot's tool result carries the same coded reason.

### 3.8 Configuration, kill switch and rollback

- Phase 1 sources come from a JSON file named by `SECRET_SOURCES_FILE`, read by the API and worker at
  start, with schema validation; an invalid file disables the feature and logs why. No settings page in
  phase 1.
- **Kill switch:** without the variable, the new tools are not offered and any call is refused. Pending
  cards fail at apply and say so on the card (3.7). Unset and restart to turn it off.
- **Rollback:** phase 1 adds no table or column. Rows it created are ordinary `Secret`, `McpServer`
  and `BotMcpServer` rows the owner manages in the UI, so reverting the code leaves working servers and
  secrets behind. Phase 2's `McpServer.sourceName` is an additive nullable column.
- **Owner's rollback for one Lead, with no deploy:** in the Rakazo UI, rotate the Lead's webhook secret
  (`bots.rotateWebhookSecret`, server-generated) and read it back with `bots.revealWebhookSecret` to give
  to the hub (and the Git host), as today; remove a wired MCP server in the UI. Both exist now and are
  unchanged by this plan.
- **Ship gate:** phase 1 did not ship until the owner confirmed the hub signs with the file's raw string
  as the HMAC key using the `webhook-*` headers (decision 6). It is satisfied. Files that fail 3.3 (the
  22-byte ones) are refused, not wired, so they cannot break deliveries.

### 3.8.1 Contract changes (all additive)

- New tool names `set_child_webhook_secret` and `wire_child_mcp_server` in `FLEET_TOOL_NAMES` (and so in
  `BUILTIN_TOOL_NAMES`). `DisabledBuiltinToolsSchema` is a string array, so existing clients are
  unaffected; the new names simply become valid.
- Four new `SECURITY_EVENT_TYPES` (3.10): new values in the output of `account.securityEvents`, which the
  mobile app does not call.
- New input schemas for the two tools (model-facing, in a `*.tool-definition.ts`).
- No new or changed RPC procedure in phase 1. `webhookConfigured`, `rotateWebhookSecret` and
  `revealWebhookSecret` are untouched. Phase 2's settings page would add new procedures only.

### 3.9 Approvals

Every change gets **a card every time, in every approval mode, allow/deny only**. No existing tool works
this way: `set_child_instructions` gets no card in Never ask, and `set_child_bot_model` can also be passed
by an "Always allow" rule or Auto review (section 2). The design:

- A new core set, `OWNER_CARD_EVERY_MODE_TOOLS` (`set_child_webhook_secret`, `wire_child_mcp_server`,
  and phase 2's `assign_mcp_server`), with `toolAsksInEveryMode(name)`. These names are also added to
  `EXPLICIT_APPROVAL_BUILTIN_TOOLS`, which already makes the card once-only (`approval-ask.ts:83`), keeps
  "Always allow" out of the rule choices (`approvalRuleEffectChoices`, `action-approval.ts:867`) and turns
  off Auto review (`run-tool-gate.ts:319,350`).
- `planActionGate` (`action-approval.ts:769`) gains an input `everyMode`, set by `run-tool-gate.ts` from
  `toolAsksInEveryMode(name)`, and checked right after the deny-rule line and **before** the Never ask
  line: `if (input.everyMode) return "ask";`. So Never ask, an "Always allow" rule (even one written
  straight to the database), and Auto review all still end in a card. A deny rule still refuses, which is
  the safer side.
- It keys on the tool name, not a per-request flag, because the gate, the card and the rule choices all
  key on names already; a flag on a shared tool would leave rules saved for that tool's other calls in play.
- The owner's Never ask setting is otherwise unchanged; this is the one place it still asks. The owner
  chose a card over an outright refusal in Never ask (decision 10).

The card is posted in the caller's thread and resolved before the pause:

- MCP: name, slug, transport, endpoint (origin highlighted), target bot name, the header or `secret` slot
  **name**, source and key, length, fingerprint. The stored canonical request is what apply runs.
- Webhook: target bot name, source and key, length, fingerprint, whether it replaces an existing
  secret, and, when it does, the Git deliveries warning (3.3). A target with a Git routine and a key is
  refused before any card (decision 11).
- Fingerprint: the first 8 hex characters of `SHA-256(value)`, computed only for values that passed 3.3
  (at least 32 bytes), so there is no short-value case. The same fingerprint is in the bot's tool result. The owner can reproduce it on the hub host
  (`sha256sum <file> | cut -c1-8`; the file's trailing newline must be trimmed first, which the card notes).

Standing approval (phase 3, optional): owner-only per-source rules with a daily cap and an expiry. These
never cover new sources, widened origins, targets out of scope, or runs that received outside content. A
bot never approves as the owner. The owner is fine with a card per wiring and wants no phase 3 rules
for now (decision 5).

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
  - `secret_source.read`: a `started` row written by `claimSecretRead` before every preview, apply and
    verify read (it must commit or there is no read, 3.2), then the result (outcome, reason code, bytes),
    to match the owner's host logs.
  - `credential.created` (`kind: "mcp"`) and `credential.changed` (`kind: "webhook"`) on apply, with
    `via: "ref"`.
  - `bot.mcp_server.assigned` / `.unassigned` when a `BotMcpServer` row is written or removed by a tool.
  - `secret_ref.refused`: rule denials (helper call, scope, origin, source, strength, rate limit, source
    gone, feature off). Best effort, since nothing was read.
  - `approval.decided`, unchanged.

## 4. Alternatives rejected

| Alternative                                                                            | Why not                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add_mcp_server` takes any file or SSH path from the bot                               | Exfiltration: the bot picks both the path and the destination. The registry removes both choices.                                                                                             |
| The admin bot reads the files with its computer's shell and passes the value as an arg | The value enters context and transcripts.                                                                                                                                                     |
| Give the admin bot a command variable and script it                                    | Command variables are readable by the bot's shell (`docs/bot-secrets.md`), and no API sets a chosen webhook secret anyway.                                                                    |
| Extend `request_secret` to accept a ref                                                | Vault items are injected into HTTP calls by `secret_request`; MCP credentials and webhook secrets live elsewhere.                                                                             |
| Add these fields to `update_bot`                                                       | Its profile edits need no card; separate tools always require one.                                                                                                                            |
| Add ref arguments to `add_mcp_server`                                                  | Not a fleet tool; approval, rules and Auto review key on its name, so settings for literal calls would cover ref calls; it writes before approval. A separate name gets a card in every mode. |
| A per-request "mandatory" flag honoured in Never ask                                   | Rules and cards key on tool names; a flag on a shared tool is easy to drop on one path. One name, one rule.                                                                                   |
| Let the bot generate the secret (`rotateWebhookSecret`)                                | The hub already holds its secret; Rakazo must be set to that value.                                                                                                                           |
| SSH `exec` of `cat` with argv quoting                                                  | The remote login shell parses the joined command, so quoting is not a boundary; SFTP with `ForceCommand internal-sftp` has no shell.                                                          |
| Spawn the system `ssh`/`sftp` binary                                                   | Needs `openssh-client` in every worker image and parsing its output; `ssh2` does the same in-process.                                                                                         |
| Hub serves files over a tailnet HTTPS endpoint                                         | Viable (3.6); needs a new hub service and another bearer token. Not phase 1.                                                                                                                  |
| One hub-specific `connect_hub_agent` tool                                              | The ref mechanism covers it and other services.                                                                                                                                               |
| Keep an operator doing steps 2 and 3                                                   | Works, but keeps a human copy-pasting secrets.                                                                                                                                                |

## 5. Steps (smallest change first)

Phase 1: webhook secret and MCP-by-ref for `ssh_file` sources, deployment config, a card every time.
No migration and no settings page.

0. Gate: decision 6 confirmed by the owner on 2026-12-02. Satisfied (3.8).
1. Contracts (additive, 3.8.1): `SecretRef`, `SecretSourceConfig` schema, the two tool names in
   `FLEET_TOOL_NAMES`, tool argument schemas; the four new `SECURITY_EVENT_TYPES`.
2. Core: key validation, value-strength check, fingerprint helper, constant-time compare;
   `OWNER_CARD_EVERY_MODE_TOOLS` and the `everyMode` input to `planActionGate` (3.9).
3. DB: `claimSecretRead` (advisory lock, window counts, `started` row, throws on failure) (3.2).
4. Adapters: `SECRET_SOURCES_FILE` loading; the `ssh_file` resolver on `ssh2` SFTP (dynamic import,
   pinned host key, timeout, size cap); one permission function (3.4) shared by both tools, run in the
   fixed order of 3.2; offered only in watched owner-started runs, hidden from helpers and refused for
   `isSubagentToolExecution`; preview/apply through `prepareFleetRequest` and the fleet card;
   `wire_child_mcp_server` (no write before approval, one transaction, no `mcp_approval` card);
   `storeBotWebhookKey` gains an optional chosen value; the backend-only stored-value compare (3.7);
   apply failure reasons on the card; audit events (3.10).
5. Docs: `docs/fleet-management.md` (the exception, the narrower scope, and the existing computer
   mismatch noted in section 2), `docs/bot-secrets.md`, `docs/self-host-audit-log.md`, and a self-host
   note with the deploy steps: the hub-side `sshd` `Match` block, `MCP_ALLOW_PRIVATE_ENDPOINT=true`, and
   an example `SECRET_SOURCES_FILE` (decision 2).

Phase 2: `assign_mcp_server` and `verify_secret_ref` with the additive `McpServer.sourceName` column;
the `store` (Infisical) resolver, which stays in phase 2 while hub tokens stay as files (decision 4); a
settings page for a user's own sources.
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
4. **Prompt-injected bot wires the wrong thing.** Watched owner-started runs only, no helpers; a card in
   every approval mode; target, endpoint and fingerprint on the card.
5. **Confused deputy.** Direct-children or listed targets only, same user as the run, never self.
   `assign_mcp_server` is limited to source-created servers (phase 2).
6. **Value changes between card and apply.** One apply read, compared then written; a mismatch aborts.
7. **A new secret-reading capability in the backend.** Only owner-registered sources; sources allow no bot
   by default; the SSH key is never reachable by bots; every check runs before the connection; no read
   without a committed audit row; kill switch (3.8).
8. **Weak chosen secret.** Values under 32 bytes or with low variety are refused (3.3).
9. **Git deliveries break on a swap.** One key signs both; the card and tool result warn (3.3).
10. **Deploy.** The live VM tracks upstream `main`; nothing here is live until the owner updates that
    checkout and restarts the service.

## 6.1 Out of scope

- Any tool that returns a secret value, or reveals a webhook secret to a bot.
- Setting a bot's own webhook secret from a tool, and token issuance or rotation on the hub side.
- Separate keys for a bot's webhook and Git deliveries.
- Any change to existing RPC procedures or their outputs.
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
  allowing no bots, wrong use or origin, run not owner-started, routine or other unattended trigger);
  `wire_child_mcp_server` argument parsing (exactly one of `secret_ref` / `header_refs`, literal values
  rejected); `add_mcp_server` behaviour unchanged; config file validation and the kill switch.
- **Resolver with a fake SFTP server:** host-key mismatch, timeout, missing file, non-regular file,
  oversize, no `exec` ever requested, stderr never surfaced.
- **Gate, every mode (core, `planActionGate` beside `action-approval.test.ts`, and through
  `run-tool-gate.ts`):** for each new tool, the result is a card (`"ask"`) in Ask mode, in Auto mode with
  a checker configured (no judge call made), in Never ask mode for an owner-started run, and in Ask mode
  with an `always_allow` tool rule for that name seeded directly; a deny rule still refuses. A control
  case shows `set_child_bot_model` is allowed under the same Never ask and Always-allow inputs, so the
  test proves the new set, not a general change.
- **Approval:** card contents with no value; the card is once-only and the rule choices omit "Always
  allow"; no `Secret`, `McpServer` or `BotMcpServer` row before Allow; no `mcp_approval` card and the
  caller never assigned; the stored request is what applies; a value change while pending aborts; a
  source removed or narrowed while pending refuses; with the kill switch off after the card was posted,
  Allow writes nothing and the card shows "Secret references are turned off on this server".
- **Helpers and order:** a call with a subagent execution id is refused with no audit `started` row and
  no SFTP connection (the fake SFTP server sees none); the tools are absent in a background helper run
  and refused there if emitted; each 3.4 refusal (scope, user, source, origin, flag off, unwatched
  trigger, routine) opens no connection.
- **Audit fail closed:** with the `security_events` insert forced to fail, preview and apply are refused
  with `audit_unavailable` and the fake SFTP server sees no connection. With 10 `started` rows in the hour
  for the caller, the 11th preview is refused, including two concurrent calls at the limit (only one
  passes).
- **Fingerprint:** a value that fails 3.3 yields a refusal whose tool result and audit row hold no
  length and no fingerprint.
- **Git warning:** replacing an existing key puts the Git warning on the card and in the tool result;
  setting a first key does not. In the product test, a Git delivery signed with the old key gets 401
  after the swap.
- **Stored-value compare:** with a sentinel as the target's current webhook secret and as a stored MCP
  credential, retry paths (match and mismatch) never put the sentinel or its encodings in the tool
  result, card, thread events, logs, audit rows or errors.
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
- **Contract:** the existing contract tests still pass with the new enum values; no RPC output changes.
- **Manual, test lane after review (the owner):** a throwaway source pointing at the hub host with a
  throwaway file, `MCP_ALLOW_PRIVATE_ENDPOINT` on, and wiring of a throwaway Lead; confirm the hub's signed
  delivery is accepted. Not done from a session.

## 8. Owner decisions (2026-12-02)

1. **New dependency:** `ssh2` is accepted, loaded with dynamic `import()` only when an `ssh_file` source
   is configured.
2. **Source host:** a dedicated SFTP-only, chrooted, read-only account on the hub host
   (`ForceCommand internal-sftp -R`, pinned host key), not a new hub HTTPS service.
   `MCP_ALLOW_PRIVATE_ENDPOINT=true` is acceptable for this tailnet-only deployment. Creating the account
   and setting the flag are host and deploy steps the operator does with the owner's OK; the code does
   neither. They are documented as deploy steps (a self-host note with the `sshd` `Match` block, the flag,
   and an example `SECRET_SOURCES_FILE`).
3. **Scope:** the Leads were created by hand, so they are listed per source in `allowedTargets`; the
   direct-children rule stays. The owner is the user of both the admin bot and the Leads.
4. **Infisical:** no. The `store` resolver stays in phase 2, and hub tokens stay as files.
5. **Standing approval:** a card for every wiring is fine; no phase 3 rules.
6. **Hub secret format (the ship gate):** confirmed. The hub signs in standard-webhook mode with the
   `webhook-id`, `webhook-timestamp` and `webhook-signature` headers. Signature v1 is
   `base64(HMAC-SHA256(Buffer.from(secret, "utf8"), "<id>.<timestamp>.<body>"))`, keyed with the raw
   file string, with no `whsec_` decoding. Agent tokens are 36 printable bytes. Most `.webhook-secret`
   files are 43 or 50 printable bytes, but some are 22 bytes and fail the 32-byte rule. The 32-byte rule
   stays: short values are refused with a reason saying the secret must first be rotated where it was
   issued. Rotating the short hub secrets is a separate, coordinated operator step, out of scope. Gate 0
   is satisfied; phase 1 can ship.
7. **Replace vs refuse:** replace an existing webhook secret after approval; refuse an MCP server name
   collision.
8. **Ref-only policy:** yes. `add_mcp_server` refuses literal `secret` / `headers` for bots with "Manage
   other bots" on and points them to the ref tool. Bots with management off are unchanged, and the mobile
   and web contract is unchanged.
9. **Audit:** the audit log is enough; no extra notification.
10. **Never ask:** show the card even in Never ask, and despite Always-allow rules and auto-approval; do
    not refuse outright.
11. **Git deliveries:** keep replace-with-warning, but if the target bot has any routine with a Git
    trigger (`on.git`), the webhook tool refuses to replace an existing key, with a clear reason. Both
    paths are tested.
12. **Unwatched runs:** the tools are offered only in watched, owner-started runs (not routines or other
    unattended runs), and refused if called anyway.

## Changes since review

### Second review (opus T-2140, sonnet T-2141)

- "A card every time" was not true as designed: `planActionGate` allows everything in Never ask before
  its `mandatory` check, `set_child_bot_model` can be passed by an Always-allow rule or Auto, and
  `add_mcp_server` is not a fleet tool. Now: two new tool names, `wire_child_mcp_server` and
  `set_child_webhook_secret`, in `FLEET_TOOL_NAMES` and a new every-mode set checked before the Never ask
  shortcut. `add_mcp_server` is left unchanged. Section 2's description of the child tools is corrected.
  Tests cover Ask, Auto, Never ask and an Always-allow rule (3.5, 3.9, 7).
- Audit and the rate limit fail closed: `claimSecretRead` must commit a `started` row under a lock before
  any read, or the call is refused (3.2, 7).
- Replacing a Lead's key also breaks its Git deliveries: a warning on the card and in the tool result, and
  a test (3.3, 3.9, 7).
- Helper calls are refused first (`isSubagentToolExecution`, `SUBAGENT_HIDDEN_TOOLS`), and every check
  runs before the SFTP connection, in a fixed order (3.2, 3.4, 7).
- References fixed: `assertSafeRemoteUrl` is `remote-mcp.ts:594`; `isFleetApprovalTool` /
  `prepareFleetRequest` are `fleet-tools.ts:74,116`.
- Found while checking: fleet tools are offered in unattended runs, and `isOwnerStartedRun` counts
  routines. The new tools require a watched owner-started run (3.4).
- The fingerprint is computed only for values that pass 3.3, and it reaches the bot's tool result (3.3).
- Phase 1 waits on the hub secret format (now decision 6); the owner's UI rollback is named (3.8).
- A card that fails at apply (kill switch, source gone, value changed, audit down) shows why (3.7).
- The idempotent retry's read of the stored credential is backend-only and tested not to leak (3.7, 7).
- Contract changes are listed and all additive; no RPC procedure or output changes (3.8.1).

### First review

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

## 9. Decision log

- 2026-12-03 (owner): add a `local_file` transport next to `ssh_file`, so phase 1 works without SSH. The
  `ssh_file` path to the hub host cannot be locked down, because Tailscale SSH bypasses the sshd chroot.
  `ssh_file` stays. See 3.6a.
