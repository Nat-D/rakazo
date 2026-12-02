# Bots that manage bots

A bot can manage your other active bots: create groups, organize the sidebar, rewrite
their instructions, pick their model and schedule them. This works on your active bots in the
current space, whoever created them. It is controlled per bot and is on for new bots.

## Settings

Open a bot's settings and expand **Advanced** to change **Manage other bots**. The switch is on web,
the Electron desktop app (which hosts the web UI) and mobile bot settings.

- New bots start with it on, including bots created by another bot, duplicates and imported agents.
  Duplicates do not inherit this setting from the source bot. Existing bots keep their setting;
  [**Import data**](./account.md) restores the exported setting.
- It is checked again each time a tool is called, so turning it off takes effect immediately.
- Subagents get none of the bot management tools, not even `list_fleet`.

## Which runs can use the bot management tools

Only runs you started can use them: a message you sent in the app or from a chat app you linked, a
follow-up to your message, the end of a call, or one of your routines. Runs started by another
bot's message, someone else in a messaging channel, a spawn, tickets or a webhook cannot use the
bot management tools, including `list_fleet`. `update_bot` remains available for changes to the
calling bot, but cannot target another bot.

In Ask and Auto, once a run receives a messaging channel or webhook message while working, every
change to the bots it manages goes through approval for the rest of that run, and an **Always
allow** choice doesn't skip it. Never ask runs them.
A follow-up counts as yours only when its source message was written by you.

## Tools

- `list_fleet`: lists active bots, groups and sections, and marks the bots the caller created. With
  `bot_id`, it instead returns only that bot's full instructions and current version.
- `create_group`: creates a group from existing bots.
- `update_group`: renames a group or adds and removes members.
- `organize_bot`: sets a section (`section`), clears it (`clear_section: true`) or sets a pin on a bot
  or a group.
- `update_bot` with `bot_id`: edits another bot's name, description, color and
  notifications, and, with an approval card, its settings, including whether it uses the team's
  computer or its own. It cannot change another bot's avatar image or instructions. Without `bot_id`
  it acts on the calling bot as before.
- `set_child_instructions`: replaces another bot's instructions. The bot passes the version it read
  with `list_fleet`.
- `set_child_bot_model`: sets or clears another bot's model and thinking level.
- `create_child_routine`: schedules a prompt for another bot, or starts it on a webhook, Git event, chat message or email.
- `archive_bot`: archives another bot after confirming its exact name. It cannot archive itself.
- `set_child_webhook_secret` and `wire_child_mcp_server`: set another bot's webhook key, or give it a
  remote MCP server, from a value the bot names but never sees. See
  [Wiring secrets by reference](#wiring-secrets-by-reference).

## Approval

In Ask and Auto, `set_child_instructions` and `set_child_bot_model` always show an approval card.
Auto-review and "Always allow" do not skip it, and the card offers allow or deny only.
`create_group`, `update_group`, `create_child_routine` and `archive_bot` follow the space's approval
mode like any other action. Never ask runs all of them. For group, instruction, model and routine
changes, the card lists what will actually run, resolved before the pause:

- Create group: the name and every member.
- Update group: the members added and removed, and the new name.
- Instructions: the whole new text, with the old and new lengths.
- Model change: the current and the new model (From and To), and a Thinking line when the thinking
  level is set or reset.
- Routine: the prompt, the resolved time and the events that start it.

If the request cannot be shown whole on the card, it is refused instead of cut off. If the bot's
instructions, model or thinking level change while the card waits, approving does not overwrite them;
the bot has to ask again.

By default, `list_fleet`, `organize_bot` and `update_bot` need no card. Space approval rules can
require one.

## What a bot cannot do

- Permanently delete a bot.
- Use bot management tools to read or request secrets, or to change them other than by reference
  (below). Instructions, profile fields and routine names and prompts containing credentials detected
  by the run's secret filter are refused. A bot with this switch on cannot pass a credential value to
  `add_mcp_server` either.
- Change another bot's permissions, memory scope, voice or app connections.
- Move a bot between spaces. Every tool works inside the space and account of the run.
- Remove itself from the group it is running in.

## Wiring secrets by reference

When the operator has set up a [secret source](./self-host-secret-sources.md), a managing bot can
set another bot's webhook signing key (`set_child_webhook_secret`) or give it a remote MCP server
whose credential comes from the source (`wire_child_mcp_server`). The bot passes the source's name
and a key, never the value. This is the one way bot management tools change a secret, and it is
narrower than the other tools:

- Only in a chat you started and are in: not in routines, not in runs started by another bot, a
  message from someone else, a ticket or a webhook, and never from a subagent.
- Only on your own bots that the calling bot created itself, or that the source lists. Bots created
  by other bots further down, and the calling bot itself, are out of reach.
- Only with a source that is yours, in this Space, and that allows this bot, this use and, for MCP,
  this endpoint.
- Every call shows a card, in every approval mode, Never ask included. An Always allow rule or
  auto-review never passes it, and the card offers Allow or Deny only. A block rule still refuses it.
- The card shows the target bot, the source and key, the value's length and fingerprint (the first 8
  characters of `sha256sum` of the file, without its trailing newline) and, for MCP, the endpoint and
  its origin. Nothing is written before you allow it. The bot's result has the same length and
  fingerprint, never the value.
- Replacing a key warns that the same key signs the bot's Git deliveries. If the bot has a routine
  started by Git deliveries, replacing its key is refused instead.
- An MCP server with a name already in use is refused, not replaced. The server goes to the target
  bot only.
- When you allow, the value is read once more, and written only if it still matches the card. If the
  value changed, the source no longer allows it, or the feature was turned off, nothing is written
  and the card says why.

## Limits

- A group has 2 to 10 members.
- Instructions are at most 20,000 characters.
- `list_fleet` returns at most 200 bots and 100 groups, and says when the result is truncated.
- A bot writes at most one set of instructions per bot per run, and must pass the version it read.
  If that bot changed in the meantime, the edit is refused and the bot reads it again.
- A secret wiring waits on at most one card per bot and value at a time. A managing bot can start at
  most 10 reads from a source an hour, and you 30 a day.

## History, events and routines

Instruction edits are saved as versions in the bot's instructions history, with the reason
"Updated by" and the name of the bot that made them.

Creating a group appends a `group.created` event to the calling bot's thread; changing a group
appends a `group.updated` event to the group's thread. Changes to a bot append `bot.updated` to that
bot's thread.

Routines a bot creates for another bot are managed by you in that bot's **Routines** screen.
The managing bot cannot list or cancel another bot's routines.
