# Secret sources

A secret source lets a bot that manages other bots wire a value it never sees: another bot's
webhook signing key, or the credential of a remote MCP server given to that bot. The bot names the
value by source and key; the server reads the file, shows the owner an approval card with its length
and fingerprint, and writes it only after the owner allows. See
[Bots that manage bots](./fleet-management.md#wiring-secrets-by-reference) for what bots can do with
it.

The feature is off until the operator configures it. Nothing here changes how people set webhook keys
or MCP credentials in the app.

## How a source is read

Phase 1 has two kinds of source: `ssh_file`, one file read over SFTP from another host, and `local_file`, one file read from a directory on the API and worker host (no SSH).

- The API and worker connect with a dedicated key, check the host's key against a pinned
  fingerprint (no trust on first use), open the file over the SFTP subsystem only, and close the
  connection. They never ask for a shell or run a command.
- The file must be a regular file of at most 16 KiB. Connecting and reading must finish within
  10 seconds.
- A value must be at least 32 printable bytes after one trailing newline is dropped, with no spaces
  and at least 16 different characters. A shorter value is refused: rotate it to a longer one where
  it was issued first.
- Every read writes a `secret_source.read` audit row before it starts, or does not happen. A
  managing bot can start at most 10 card reads an hour, and an owner 30 a day.

## Deploy steps

These run on hosts you control, with the owner's agreement. Rakazo never creates the account or
changes these settings itself.

### 1. A read-only SFTP account on the source host

Create a dedicated account, for example `rakazo-reader`, with no password and no shell. Make a
root-owned directory to chroot it into, and put a read-only bind mount of only the files it may read
inside it:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin rakazo-reader
sudo install -d -o root -g root -m 0755 /srv/rakazo-reader /srv/rakazo-reader/agent-tokens
sudo mount --bind -o ro /path/to/agent-tokens /srv/rakazo-reader/agent-tokens
```

Add a `Match` block to `/etc/ssh/sshd_config` and reload `sshd`:

```text
Match User rakazo-reader
    ForceCommand internal-sftp -R
    ChrootDirectory /srv/rakazo-reader
    AuthenticationMethods publickey
    PasswordAuthentication no
    PermitTTY no
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    AllowAgentForwarding no
    PermitTunnel no
```

`-R` makes the SFTP server read-only. The chroot, not Rakazo, bounds which files can be read,
symbolic links included. Keys are paths from the chroot's root: `agent-tokens/lead-one` reads
`/srv/rakazo-reader/agent-tokens/lead-one`.

### 2. A key and a pinned host key

On the Rakazo host, make a key for this source only, readable only by the user the API and worker
run as:

```sh
ssh-keygen -t ed25519 -N "" -C rakazo-secret-source -f /etc/rakazo/secret-source-hub
chmod 600 /etc/rakazo/secret-source-hub
```

Put the `.pub` half in the reader account's `authorized_keys` on the source host. Then read the
source host's own key fingerprint on that host (not over the network) for the pin:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub   # prints SHA256:...
```

### 3. The source list

Write a JSON file readable by the API and worker, and name it with `SECRET_SOURCES_FILE` on both:

```json
{
  "sources": [
    {
      "name": "hub",
      "userId": "<owner's user id>",
      "spaceId": "<Space id>",
      "transport": {
        "kind": "ssh_file",
        "host": "hub.example.test",
        "port": 22,
        "user": "rakazo-reader",
        "hostKeySha256": "SHA256:<43 characters from step 2>",
        "privateKeyFile": "/etc/rakazo/secret-source-hub"
      },
      "allowedUses": ["webhook_secret", "mcp_credential"],
      "allowedOrigins": ["https://hub.example.test:8443"],
      "allowedBots": ["<id of the managing bot>"],
      "allowedTargets": ["<id of a bot created by hand>"]
    }
  ]
}
```

- The ids are the database ids of the owner, the Space and the bots. A managing bot sees bot ids
  in `list_fleet`.
- A source belongs to one user in one Space. Only runs that user starts in that Space can use it,
  and only on that user's bots.
- `allowedBots` lists the managing bots that may use it. It is empty unless you fill it, and then no
  bot can.
- A bot may wire values into the bots it created itself and into those listed in `allowedTargets`.
  List bots that were created by hand there.
- `allowedUses` picks `webhook_secret`, `mcp_credential` or both. `allowedOrigins` lists the MCP
  endpoint origins (`https://host:port`, nothing after it) a value may be sent to.

A `local_file` source swaps the `transport` for a directory, for example `/etc/rakazo/secrets`:

```json
"transport": { "kind": "local_file", "directory": "/etc/rakazo/secrets" }
```

The directory must be absolute and readable by the API and worker user, and writable only by its
owner (a group- or world-writable directory logs `secret_sources.directory_writable`). Keys name files
under it. Symlinks that lead outside the directory, directories, pipes and files over 16 KiB are
refused. The `ssh_file` steps above are not needed for it.

The file is read when the API and worker start. If it is missing or does not match this shape, the
feature stays off and the log says why (`secret_sources.unreadable` or `secret_sources.invalid`).

### 4. Private MCP endpoints

An MCP endpoint on a private network, such as a tailnet-only host, is refused unless the API and
worker set `MCP_ALLOW_PRIVATE_ENDPOINT=true`. That setting is deployment-wide: it lets every user's
MCP servers reach private addresses. A source's `allowedOrigins` never relaxes it.

### 5. Restart

Restart the API and worker so they read the new settings.

## Turning it off and rolling back

- Remove `SECRET_SOURCES_FILE` and restart. The tools are no longer offered, any call is refused,
  and a card still waiting fails when allowed, saying so on the card.
- Nothing here adds a table or a column. Keys and MCP servers wired this way are ordinary ones that
  the owner manages in the app: rotate a bot's webhook key in its settings, or remove an MCP server.

## Rotating the reader key and the host key pin

Rotation is manual. Add the new public key to the reader account, switch `privateKeyFile` to the new
key, restart, then remove the old public key. If the source host's key changes, reads fail with
`host_key_mismatch` in the audit log until you check the new fingerprint on that host and update
`hostKeySha256`.
