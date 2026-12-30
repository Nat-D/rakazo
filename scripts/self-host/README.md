# Self-host scripts (fork only)

Scripts for updating the fork's self-hosted VM safely. The design is in
`docs/plans/self-host-vm-update.md` (the plan); section numbers below refer to it.

| File             | What it is                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `update-vm.sh`   | The update: stop, back up, fast-forward to the pinned commit, install, start once, smoke test. |
| `rollback-vm.sh` | The rollback: code only, or with `--restore-db` the database too (not rehearsed yet, below).   |
| `lib.sh`         | Shared bash for both.                                                                          |
| `env-probe.mjs`  | Yes/no answers about the effective settings, never values.                                     |
| `smoke-dev.mjs`  | The web module-graph crawl (below), also run by the update.                                    |

**Merging is not a deploy. Running `update-vm.sh` or `rollback-vm.sh` on the VM is.** Only Nat
runs them, or a bot Nat asked to run them for a specific merge. Never from a hub session.

**Stopping the service cuts off running bot turns.** Every update and rollback stops
`rakazo.service`, which ends whatever a bot is doing at that moment: a turn in progress is cut off
partway through, not paused. Run them when no bot is in the middle of a turn.

## First run (P1-P4, once)

The scripts refuse to run (exit 2) until all of this is done. Each step only reads, except the
dump in step 5.

1. **P1, remote.** `git remote -v` in the checkout. `origin` must be the fork. Record the exact URL
   as `origin_url`.
2. **P2, probe.** `scripts/self-host/update-vm.sh --probe` changes nothing and prints fixed tokens:
   the unit's commands, `unit_hash`, `postgres_stopped_by_unit`, the settings tokens
   (`backend=compose|managed|unsupported`, `tailnet=on|off`, `dev_host`, `api_host`,
   `supervisor_host`, and `web_port`/`api_port`/`supervisor_port` as `unset|default|other`), Serve,
   host size, other workers and the journal mode. Stop if `backend=unsupported`, `run_with=set`,
   any port is `other`, or `dev_host`, `api_host` or `supervisor_host` is `other`: the update does
   not support that setup, and Nat changes it first.
3. **P3, journal.** The probe's `journal=unit` or `journal=field`.
4. **The config**, `~/.config/rakazo-update.conf` (not secret, nothing from `.env`):

   ```ini
   # P4: <link to the PR recording the T5 rehearsal>
   origin_url=<P1>
   db_backend=compose            # or managed
   compose_project=<from the probe; compose only>
   compose_files=<space-separated, relative to the checkout; compose only>
   unit_hash=<from the probe>
   tailnet=on                    # the probe's tailnet token
   dev_host=unset                # or loopback
   journal=unit                  # or field
   postgres_stopped_by_unit=no   # from the probe
   ```

5. **One-time manual dump.** The VM still holds a deferred migration from 3 Dec 2026 that any
   start applies, so a dump must exist before the script runs for the first time. The update
   refuses until `~/backups/rakazo/` holds a readable `bootstrap-*.dump` (or a dump from an earlier
   run). For `compose`, from the checkout:

   ```sh
   umask 077; mkdir -p ~/backups/rakazo
   docker compose --env-file .env -p <compose_project> -f <file>... exec -T postgres \
     sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     > ~/backups/rakazo/bootstrap-$(date -u +%Y%m%dT%H%M%SZ).dump
   ```

   For `managed`: `docker exec rakazo-dev-postgres pg_dump -Fc -U rakazo -d rakazo >
   ~/backups/rakazo/bootstrap-<stamp>.dump`. Credentials stay inside the container.
6. **P4, rehearsal.** T5 (below) has passed on a scratch VM with the same backend and `tailnet`
   setting. No live run before that.

## Run an update

From emilion, as `nat`, paste this as is. It runs the scripts from `origin/main`, not from the
old checkout:

```sh
lxc exec rakazo -- su -l ubuntu -c 'export XDG_RUNTIME_DIR=/run/user/$(id -u); d=$(mktemp -d) || exit 1; trap "rm -rf -- \"\$d\"" EXIT; . ~/.nvm/nvm.sh >/dev/null && cd ~/rakazo && git fetch -q origin main && (for f in update-vm.sh rollback-vm.sh lib.sh smoke-dev.mjs env-probe.mjs; do git show origin/main:scripts/self-host/$f > "$d/$f" && test -s "$d/$f" || { echo "could not fetch $f from origin/main" >&2; exit 1; }; done) && bash "$d/update-vm.sh"; echo "exit=$?"'
```

- `su -l ubuntu -c`, not `sudo -u ubuntu -i bash -c '...'`: `sudo -i` hands the command to the
  login shell, which expands `$d` and `$f` too early (empty), so every redirect becomes `> /` and
  you get `bash: line 1: /: Is a directory` and exit=1 before the script starts (seen 2026-12-06;
  nothing changed on the VM).
- Each file must come out of `git show` non-empty, or nothing runs (`could not fetch <file>`,
  exit=1). The temp directory is removed when the shell exits; `update-vm.sh` has copied itself
  to its own run directory by then.
- nvm is sourced because `node` is not on `PATH` in a non-interactive login shell.
- The scripts come from `origin/main` because `update-vm.sh` copies itself from the old checkout,
  which can lack fixes the update brings in (the first live run's checkout predated #32).

For someone already in an interactive `ubuntu` shell on the VM, whose checkout's scripts are
current, the plain form works:

```sh
~/rakazo/scripts/self-host/update-vm.sh
```

The script sets `XDG_RUNTIME_DIR` itself if unset (the export above is belt and braces). It copies itself to `~/.local/state/rakazo-update/run-<stamp>/` and runs from there, so
an update run from the checkout uses the script version of the old commit. What it does (plan section 3.1):

1. Preflight, nothing changed: lock, unit shape, backend and settings, `main` (or a hand-detached
   `HEAD` that main leads to), origin URL, no tracked changes, no foreign listener on 5173, 3100 or
   7091, disk space, the first-run dump.
2. The only fetch. `origin/main` is pinned to a SHA and everything after uses that SHA, so a merge
   during the run is picked up by the next run, not this one. It works out which `-- deferred`
   migrations the start will hold back (new in this update) and which it will apply (held by an
   earlier start), reading Postgres read-only inside the container.
3. Stop the unit and wait for the ports (a unit-scoped kill if its own processes linger).
4. Check Postgres is the same container, then dump it to `~/backups/rakazo/` (newest 10 kept).
5. Fast-forward `main` to the pinned SHA, `pnpm install --frozen-lockfile`, `pnpm db:generate`.
   Tracked files a lifecycle script changed are restored and named in the summary.
6. Start once. Every start runs migrations, so it starts once. When a deferred migration is held
   back, the Vite cache is cleared before that start, because there is no retry then. Right before
   the start it checks 5173, 3100 and 7091 are still free (a process that bound one during the
   backup or install is exit 6, not started). The start runs with a runtime drop-in,
   `$XDG_RUNTIME_DIR/systemd/user/rakazo.service.d/zz-rakazo-update-no-restart.conf`
   (`Restart=no`, then `systemctl --user daemon-reload`), so that a crash after it is not followed
   by systemd's own restart, which would be a second migration run. The script removes the
   drop-in and reloads again when it exits, whatever the exit code; the unit file is never
   changed.
7. Smoke test (plan section 9): unit active, api `/health` and `/ready`, supervisor `/health`, the
   worker (a process in the unit whose working directory is `apps/worker`; the heartbeat file is
   supporting evidence only), loopback listeners in the unit on all three ports, web `/`, the
   module-graph crawl, the journal, and Serve unchanged. If only the crawl or the journal check
   failed and nothing is held back, it retries once with a cleared Vite cache. Throughout, two
   things end the test at once and stop the unit: systemd restarted it or is about to
   (`NRestarts` grew, or `auto-restart`; the fallback if the drop-in could not be loaded), exit 8;
   and `dev.mjs` moved off the default ports (its `[dev] Open …:<port>` line names another web
   port, or the unit listens one `choosePorts()` block up while a default port has no listener of
   its own), exit 6.

Options: `--clear-vite-cache` (clear before the start), `--apply-deferred` (allow a repair run,
where `origin/main` has not moved, that applies held deferred migrations), `--allow-rolled-back`
(install the commit that was rolled back), `--probe` (P2).

The summary names the old and new commit, the dump, held-back and applied migrations, the number
of starts and each check. Every run writes `~/.local/state/rakazo-update/<stamp>.log` (mode 0600);
the newest 20 are kept. No output contains `.env` values, unit environment values or connection
strings.

### Exit codes

**6, 8, 9, 10 and 11 mean Rakazo is down.** The last line then starts with `RAKAZO IS DOWN:` and names
the next step. Whoever ran the script relays a non-zero exit to Nat at once; there is no pager.

| Code     | Meaning                                                                                                                                                                                                               | Service after the exit                                                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0        | Updated (or repair run), smoke test passed                                                                                                                                                                            | running the new code                                                                                                                                    |
| 2        | Refused before anything changed (preflight, settings, lock, first-run dump, rolled-back commit, repair run with held migrations; for the rollback, a held migration already applied, before the stop or while it ran) | untouched (applied while the rollback ran: restarted on the unchanged tree)                                                                             |
| 3        | Not a fast forward, the fetch failed, or the fast-forward to the pinned SHA failed                                                                                                                                    | running the old code                                                                                                                                    |
| 4        | Backup failed, or Postgres changed across the stop; for `--restore-db`, the safety dump, the restore into the temp database, its check or a rename failed (the live database is untouched, the temp one dropped)      | running the old code, restarted without a fresh backup (the summary names the previous dump)                                                            |
| 5        | Install or generate failed on the new code; rolled back to the old code, which passed                                                                                                                                 | running the old code                                                                                                                                    |
| 6        | A port is still held after the stop, was taken before the start, or `dev.mjs` moved to other ports after the start (the unit is stopped at once)                                                                      | **down**                                                                                                                                                |
| 7        | Running, but a smoke check failed                                                                                                                                                                                     | running, **degraded**                                                                                                                                   |
| 8        | The unit failed to start, stopped during the smoke test, or systemd restarted it after the script's start (the unit is stopped at once)                                                                               | **down**                                                                                                                                                |
| 9        | `node_modules` may not match the code (install failed on the old code too, the run was interrupted during install, or the fast-forward failed in the run after such an interruption)                                  | **down**, on purpose                                                                                                                                    |
| 10       | The run stopped the unit and failed before its dump, and a start would apply a held deferred migration with no dump from this run                                                                                     | **down**, on purpose                                                                                                                                    |
| 11       | `--restore-db`: a rename failed halfway and could not be undone, so no database has the live name                                                                                                                     | **down**, on purpose                                                                                                                                    |
| 130, 143 | Interrupted (SIGINT, SIGTERM); 9 or 10 instead under those exits' conditions                                                                                                                                          | between the stop and the start: running the old code, restarted by the trap (down if it was down before the run); after the start: as the start left it |
| other    | An unexpected command failure; a bug, see the run log                                                                                                                                                                 | as for 130 and 143                                                                                                                                      |

If the unit was not running when the run started, a failure after the stop leaves it down: exits
2, 3 and 4 then also end with `RAKAZO IS DOWN:` and write `down-since`.

When exit 7 names `module graph`, the run log has `smoke-dev.mjs`'s `FAIL` lines. A `SKIP` line for a
canary is not a failure: the checkout (after a rollback, an older one) does not have that file.
`none of the 2 canary files is in --root` means `CANARIES` in `smoke-dev.mjs` needs updating, not
that Rakazo is broken; check the web app on the phone before acting on it.

## Rollback (code only)

From emilion, the same form as the update (swap the script name; add its flags after `bash "$d/rollback-vm.sh"`):

```sh
lxc exec rakazo -- su -l ubuntu -c 'export XDG_RUNTIME_DIR=/run/user/$(id -u); d=$(mktemp -d) || exit 1; trap "rm -rf -- \"\$d\"" EXIT; . ~/.nvm/nvm.sh >/dev/null && cd ~/rakazo && git fetch -q origin main && (for f in update-vm.sh rollback-vm.sh lib.sh smoke-dev.mjs env-probe.mjs; do git show origin/main:scripts/self-host/$f > "$d/$f" && test -s "$d/$f" || { echo "could not fetch $f from origin/main" >&2; exit 1; }; done) && bash "$d/rollback-vm.sh"; echo "exit=$?"'
```

In an interactive `ubuntu` shell:

```sh
~/rakazo/scripts/self-host/rollback-vm.sh            # to the commit the last update started from
~/rakazo/scripts/self-host/rollback-vm.sh --to <sha> # an older commit that main contains
```

Use it when the new code is broken and the database is fine. With the unit stopped, it forgets
the rolled-back update's held-back deferred migrations (deletes their `_deferred_migrations` rows)
so the next update holds them back again. Then it moves `main` back with `git reset --keep` (never
a detached `HEAD`), installs, generates, starts once and runs the smoke test. It refuses (exit 2,
nothing stopped) once one of those migrations was applied, for example by a manual restart: the
old code would read what that migration dropped, and only `--restore-db` helps.

After a rollback, `update-vm.sh` refuses the same commit (exit 2) until a later one is merged, or
until `--allow-rolled-back` is passed.

**Not rehearsed yet.** Whether the old code starts on a database the new code migrated is checked
on a scratch VM (T5 step 2) before the first live run. Until then nothing here claims that the
code-only rollback works.

## Database restore (`--restore-db`)

**Not rehearsed yet.** T5 step 3 restores a dump on a scratch VM and checks `/ready`, a login and
a read in the app. Until it passes, nothing here claims that the restore works. A restore is Nat's
decision.

```sh
~/rakazo/scripts/self-host/rollback-vm.sh --restore-db --yes-lose-writes-since <stamp>
~/rakazo/scripts/self-host/rollback-vm.sh --restore-db --yes-lose-writes-since <stamp> --to <sha> --dump <path>
```

Use it when a migration damaged data, or the old code cannot run on the migrated schema (the
code-only rollback refuses once a held-back migration was applied). **Every write since the dump is
lost.** `<stamp>` is the time in the dump's name, `rakazo-<stamp>-<commit>.dump` (the update's
summary prints the command with it); anything else is refused before the stop. Without `--to` and
`--dump` it restores the last update's dump and moves the code to the commit that update started
from. With them, the dump must have been taken on that commit, and `--to` may name the current
commit to restore the database only.

After the same preflight and stop as the code-only rollback:

1. A safety dump of the current database, `~/backups/rakazo/pre-rollback-<run stamp>.dump`, never
   pruned.
2. Inside the Postgres container: create `<db>_restore_<run stamp>` owned by the current
   database's owner, `pg_restore --exit-on-error --single-transaction --no-owner --role=<owner>`
   the dump into it, give its `public` schema the owner the `.meta` recorded when that is not the
   default `pg_database_owner` (`--no-owner` keeps the new database's own), set the database
   settings and comment the `.meta` recorded, and
   compare it with that `.meta`: `_prisma_migrations` row count, deferred migrations, extensions,
   schemas, owners, and the `rakazo_app` grants and default privileges.
3. Only then end any connection to the live database, rename it to
   `<db>_prerollback_<run stamp>`, and rename the temp database to `<db>`.
4. The code-only steps: `main` back to the target, install, generate, one start, smoke test.
   Nothing is forgotten: the restored database predates the update.

Before the renames, any failure leaves the live database untouched: the temp database is dropped,
the unit starts on the code it was on, exit 4. If the second rename fails, the first is renamed
back (exit 4). If that fails too, nothing is dropped and the unit stays down (exit 11).

**The previous database is never dropped by the script.** The summary prints its name and the
`DROP DATABASE` command; this is the only output that names the database. Nat runs the command
once the restored app is checked, from the checkout, inside the container (`compose`; for
`managed`, `docker exec -i rakazo-dev-postgres psql -U rakazo -d postgres`):

```sh
docker compose --env-file .env -p <compose_project> -f <file>... exec -T postgres \
  sh -c 'exec psql -U "$POSTGRES_USER" -d postgres' <<'SQL'
DROP DATABASE "<db>_prerollback_<run stamp>";
SQL
```

Never use `scripts/restore.sh` instead: it ends by starting the containerised services on the
same ports.

## Cold boot

The unit's `ExecStartPre` (`docker compose ... up postgres -d --wait`) runs under the unit's
`TimeoutStartSec`. The unit sets none, so it gets systemd's 90 s. After the host reboot on
2026-12-06 that was too short: the first start was killed while Postgres was still becoming
healthy, and only `Restart=on-failure` brought Rakazo up (`NRestarts=1`). The drop-in
`systemd/rakazo.service.d/10-cold-boot.conf` sets `TimeoutStartSec=300` (why 300 s is in the
file). It changes no `Exec*`/`EnvironmentFile=` line, so `unit_hash` and P2 stay valid, and
`--probe` prints `unit TimeoutStartUSec=...` to check it. Installing it is a change to the live
unit, so Nat does it, as `ubuntu` on the VM, from an up-to-date checkout:

```sh
mkdir -p ~/.config/systemd/user/rakazo.service.d
install -m 0644 ~/rakazo/scripts/self-host/systemd/rakazo.service.d/10-cold-boot.conf \
  ~/.config/systemd/user/rakazo.service.d/
systemctl --user daemon-reload
systemctl --user show -p TimeoutStartUSec rakazo.service   # TimeoutStartUSec=5min
```

`daemon-reload` does not restart the unit; the value applies from the next start. While an
update's start waits on `ExecStartPre` it can now take up to 300 s before systemd gives up,
instead of 90 s; on a warm start Postgres is already healthy and this costs nothing.

Optional, so a slow Postgres fails `ExecStartPre` with Compose's own message rather than being
killed by systemd: add `--wait-timeout 240` to that `ExecStartPre` line (Compose v2.20 or newer;
`docker compose up --help | grep wait-timeout`). That edits the unit's `ExecStartPre`, so
`unit_hash` changes: redo P2 (`--probe`) and update `unit_hash` in `~/.config/rakazo-update.conf`
afterwards, or the next update refuses with exit 2.

## Computer memory

Each bot computer (the Team Computer too) gets a memory ceiling, with swap off: the supervisor
sets `Memory` and `MemorySwap` to the same value. Upstream's default is 2 GiB
(`RAKAZO_COMPUTER_MEMORY`, `infra/sandboxes/supervisor/src/computer-spec.ts`). On this host that
was too little: on 30 Dec 2026 the Team Computer kept evicting its file cache and re-reading it
from the slow disk, which stalled everything on it. The running container was raised by hand with
`docker update --memory 4g --memory-swap 4g`. That lasts only until the container is recreated (a
new computer image, a changed mount, DNS, GPU or locale setting, or removing it).

The drop-in `systemd/rakazo.service.d/20-computer-memory.conf` sets
`FORK_COMPUTER_MEMORY_DEFAULT=4g`. This fork-only variable replaces only the 2g default. Unset or
blank, the default stays 2g.

How the value reaches the supervisor under `rakazo.service`:

1. systemd builds the environment from the user manager's environment, then `Environment=` (unit
   and drop-ins), then any `EnvironmentFile=`. A file value overrides `Environment=`.
2. `pnpm dev` runs `dev.mjs`, which passes its whole environment to turbo
   (`--env-mode=loose`) and from there to the supervisor.
3. The supervisor's `loadRootEnv()` reads `.env` without overriding anything: a `.env` key fills
   in only a variable the process does not have yet. A key that is present but blank fills it in
   as blank.
4. `computerResourceLimits()` treats blank as unset. The result, first match wins:
   a non-blank `RAKAZO_COMPUTER_MEMORY` from any of those places, then a non-blank
   `FORK_COMPUTER_MEMORY_DEFAULT`, then `2g`.

So the VM's `.env`, where `RAKAZO_COMPUTER_MEMORY=` is present but blank, gets 4g from the
drop-in. A non-blank value there (for example `RAKAZO_COMPUTER_MEMORY=3g`) still wins, whether
the unit loads `.env` with `EnvironmentFile=` or the supervisor reads it itself. A drop-in setting
`RAKAZO_COMPUTER_MEMORY=4g` directly would not work that way. It would override an explicit
`.env` value, and if the unit loads `.env` with `EnvironmentFile=`, `.env`'s blank value would
override the drop-in. That is why the drop-in uses its own variable. A malformed value stops the
supervisor at startup with an error naming `FORK_COMPUTER_MEMORY_DEFAULT`. Keep the drop-in at 4g
or less: the VM runs the rest of Rakazo too.

**Only new containers get it.** The supervisor reuses an existing computer when its image,
network, user, DNS, mounts, GPU, locale, proxy auto-config, control port and home volume match.
It does not compare memory, so the new setting never recreates a computer by itself. A computer
created before the restart keeps the limit it has (today, 4g from the `docker update`). The next
computer created after the restart gets 4g.

**Install.** This changes the live unit, so Nat does it, as `ubuntu` on the VM, from a checkout
that has this file. It changes no `Exec*`/`EnvironmentFile=` line, so `unit_hash` and P2 stay
valid:

```sh
mkdir -p ~/.config/systemd/user/rakazo.service.d
install -m 0644 ~/rakazo/scripts/self-host/systemd/rakazo.service.d/20-computer-memory.conf \
  ~/.config/systemd/user/rakazo.service.d/
systemctl --user daemon-reload
systemctl --user cat rakazo.service | grep '^Environment=FORK_COMPUTER_MEMORY_DEFAULT='
```

`daemon-reload` does not restart the unit. The supervisor reads the value when it starts, so it
applies from the next start of `rakazo.service`, for example the next `update-vm.sh` run (that run
must also bring in the supervisor code that reads it). Do not restart the service just for this:
the running Team Computer already has 4g, and a restart cuts off running bot turns. Do not edit
`.env`.

**Check**, after that start and without printing other variables:

```sh
cg=/sys/fs/cgroup$(systemctl --user show -p ControlGroup --value rakazo.service)
for p in $(cat "$cg"/cgroup.procs "$cg"/*/cgroup.procs 2>/dev/null); do
  tr '\0' '\n' < /proc/$p/environ 2>/dev/null | grep -qx 'FORK_COMPUTER_MEMORY_DEFAULT=4g' && echo "pid $p has it"
done | wc -l   # more than 0: the unit's processes, the supervisor among them, have the value
```

When a computer is next created, `docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' <container>`
shows `4294967296 4294967296`.

**Roll back:**

```sh
rm ~/.config/systemd/user/rakazo.service.d/20-computer-memory.conf
systemctl --user daemon-reload
```

From the next start, new computers get 2g again (or `RAKAZO_COMPUTER_MEMORY` when it is set).
Existing computers keep their limit until they are recreated. To lower a running one right away,
use `docker update --memory 2g --memory-swap 2g <container>`. If it already uses more than that,
it may fail or its processes may be killed by the kernel, so ask Nat first.

## Rakazo is down

Read the `RAKAZO IS DOWN:` line; `~/.local/state/rakazo-update/down-since` records when.

- **Exit 6:** a process outside the unit took a port during the stop, the backup or the install.
  Stop that process, then `systemctl --user start rakazo.service`. If the unit had started and
  `dev.mjs` moved to other ports, that start already ran the migrations: the `RAKAZO IS DOWN:` line
  then names any migration it held back, and starting again applies it (ask Nat first, or run
  `rollback-vm.sh` instead).
- **Exit 8:** see the journal lines printed above it. Roll back with `rollback-vm.sh` or ask Nat.
  When the line says systemd restarted the unit, the script stopped it so that no further start
  runs migrations; do not start it by hand on that code.
- **Exit 9:** do not `systemctl --user start` the unit by hand: it would run the code on
  dependencies installed for other code. Run `update-vm.sh` again when the network is back; it
  installs and generates before its single start. After an interrupted rollback, run
  `rollback-vm.sh` again (without `--restore-db`).
- **Exit 11:** a `--restore-db` swap stopped halfway and could not be undone, so no database has
  the live name. Do not start the unit: for the `managed` backend `dev.mjs` would create an empty
  database. The `RAKAZO IS DOWN:` line names both databases; ask Nat.
- **After `--restore-db` swapped the database** but failed before the old code started, the unit
  stays down whatever the exit code: the newer code would migrate the restored database. Run
  `rollback-vm.sh` without `--restore-db` to finish.
- **Exit 10:** fix whatever broke the backup (the run log says), then run `update-vm.sh` again: it
  dumps before it starts.
- **Exit 2, 3 or 4 with `RAKAZO IS DOWN:`:** the unit was not running when the run started, and
  the run failed after its stop and before its start. Fix what the message names, then run the
  script again; it starts the unit.
- A repair run (`origin/main` unchanged) is refused while held deferred migrations are due. Either
  run `update-vm.sh --apply-deferred` (start on the current code and apply them) or
  `rollback-vm.sh`.

## Recovery

Never run `git switch`, `git checkout`, `git reset`, `git pull` or `git clean` in the checkout
while the unit runs: `tsx watch` and Vite pick the change up at once, which is the half-updated
stack from the 3 Dec incident. Every move of the tree happens inside the two scripts, between a
stop and a start. A changed tracked file, another branch, or a detached `HEAD` that `main` does
not lead to is refused; ask Nat.

**Manual restarts, reboots and systemd's restart-on-failure are migration runs too.** Each applies
any held deferred migration, which ends the window in which a code-only rollback is safe. That is
unchanged from before these scripts, except during a run: from the script's start until it exits,
the runtime drop-in above turns `Restart=` off, and a restart that happens anyway stops the unit
(exit 8). If a run was killed before it could remove the drop-in, the next run removes it; until
then (or a reboot, since it lives in `$XDG_RUNTIME_DIR`) the unit is not restarted on failure.

**Tailscale Serve.** The scripts never change Serve or Funnel. They only read
`tailscale serve status --json` before the stop and after the start, and a difference fails the
run (exit 7). With `RAKAZO_DEV_TAILNET=1`, `dev.mjs` turns Serve off when it exits and on after
each start. T5 step 4 observed, on a scratch VM with the live unit's shape (no `ExecStop`,
`KillMode=mixed`, `TimeoutStopSec=30`, `Restart=on-failure`, `RestartSec=10`):

- a plain `systemctl --user stop rakazo.service` calls `tailscale serve --https=5173 off`: Serve
  is off while the app is down, and the phone gets a connection error;
- the unit-scoped `systemctl --user kill --signal=SIGKILL rakazo.service` makes no `off` call, so
  Serve stays on and points at a closed port (a proxy error on the phone). With `KillMode=mixed`
  that command also prints `Failed to send signal SIGKILL to auxiliary processes: Invalid
  argument` and exits non-zero while the unit's processes still die; the scripts log it and let
  the port check decide.

So after a failed run Serve is usually off. When a run starts while the unit is not active
(`down-since` from an earlier exit, or stopped by hand), the reading before the stop is that
"down" state, and the smoke test instead expects what the unit sets: 5173 proxied to
`http://127.0.0.1:5173`, every other Serve entry as read. When the unit was active, the reading is
compared as it is.

## Check the web app by hand: `smoke-dev.mjs`

`smoke-dev.mjs` loads the running web dev server's module graph the way a browser does. It catches
the failure from 3 Dec 2026, when the dev server kept running across a `git pull` and the phone got
Vite's `Failed to resolve import` overlay. It needs Node 24 and nothing else: no install, no
database, no systemd.

Run it on the VM, as the user the service runs as, after every restart of the service:

```sh
node scripts/self-host/smoke-dev.mjs --root <checkout>
```

`<checkout>` is the directory the service runs `pnpm dev` from. It defaults to
`$RAKAZO_UPDATE_ROOT`, else the checkout the script is in. The server defaults to
`http://127.0.0.1:5173`. Pass `--base` for another port, which must be on a loopback address.

What it does:

- Fetches `/`, then every `<script type="module">` and everything those import, breadth first:
  static imports, re-exports and `import("…")`, including lazy routes and Vite's pre-bundled
  dependencies.
- Always fetches the canaries under `/@fs<checkout>/`: `packages/chat-ui/src/markdown-math.web.tsx`,
  the file whose import broke on 3 Dec, and `packages/chat-ui/src/markdown.web.tsx`, which every
  commit since the fork has. A canary the checkout does not have is skipped with
  `SKIP <url> canary skipped: not in this commit`, not failed: a rollback runs the newer copy of
  this script against an older tree (found in the T5 rehearsal, where rollbacks to 6e755bb4d ended
  exit 7 on a healthy stack). It fails only when none of the canaries is there, and a skipped
  canary never hides a broken import elsewhere in the graph.
- Fails on any non-2xx answer, or a body containing `Failed to resolve import`,
  `Pre-transform error` or `does the file exist?`. When Vite answers 504 `Outdated Optimize Dep`,
  it retries 3 times, 2 s apart, then starts the whole crawl again from `/` once.
- Read-only. It sends only GET requests to loopback and follows no redirects. It prints one line
  per failing URL with at most 200 characters of the error, never a module body. The crawl also
  warms Vite's caches, so the phone's first load is faster.

Exit codes: `0` passed, `1` a check failed, `2` bad arguments (for example a non-loopback
`--base`).

Options: `--timeout <s>` (overall, default 300), `--request-timeout <s>` (default 60),
`--max-modules <n>` (default 5000; more fails, since it means a runaway crawl),
`--concurrency <n>` (default 8), and `--request-log <file>` (one `<status> <url>` line per
request, mode 0600).

If it fails with `Failed to resolve import` right after an update, the dev server is most likely
running code from before the update. Restart the service (with Nat) and run it again. If it still
fails, the import really is broken at that commit.

## Tests

- **T1, T2 and T3** (`self-host.test.mjs`): `node --test scripts/self-host/self-host.test.mjs`.
  Runs in `.github/workflows/self-host.yml` on every pull request and push to `main`. T1 runs both
  scripts against a temp checkout and a bare remote, with the shims in `test-shims/` standing in
  for systemd, the Postgres container, the journal, `ss`, `curl`, Tailscale and pnpm, plus a
  logging `git`. The systemd shim holds and applies deferred migrations the way `dev.mjs`'s
  migrate does. T2 covers `smoke-dev.mjs`. T3 pins what the scripts rely on in upstream code, so an
  upstream merge that moves it fails CI instead of the VM.
- **T1 on real Postgres** (`real-postgres.test.sh`, run by `self-host.test.mjs`): the `.meta`
  snapshot, the restore, its check and the swap from `lib.sh` and `rollback-vm.sh`, against a
  database shaped like Rakazo's (grants and default privileges for `rakazo_app`, a sequence, views,
  a partitioned table, database settings and comment), once with `public` as Compose leaves it and
  once given to another role. The T1 shims only pattern-match SQL, so this is what catches a query
  real Postgres rejects. It skips unless `RAKAZO_SELF_HOST_TEST_PG_CONTAINER` names one or more
  running, disposable Postgres containers (it creates and drops `pgtest_*` databases and roles,
  and creates `rakazo_app` when missing); CI starts 16 and 18. By hand, with Docker:

  ```sh
  docker run -d --rm --name selfhost-pg -e POSTGRES_USER=rakazo -e POSTGRES_PASSWORD=scratch postgres:16
  # wait until: docker exec selfhost-pg psql -h 127.0.0.1 -U rakazo -c 'SELECT 1'
  RAKAZO_SELF_HOST_TEST_PG_CONTAINER=selfhost-pg node --test scripts/self-host/self-host.test.mjs
  docker stop selfhost-pg
  ```

- **T4** (test lane, a scratch checkout, no Docker): run `pnpm install`, start only
  `pnpm --filter @rakazo/web dev`, then `node scripts/self-host/smoke-dev.mjs --root "$PWD"`. It
  passes. Then stop the dev server, add these two lines to the top of
  `packages/chat-ui/src/markdown-math.web.tsx`, start it again and rerun the smoke test:

  ```ts
  import { bestEffort as missing } from "@rakazo/logging-missing/best-effort";
  void missing;
  ```

  It exits 1 with `Failed to resolve import "@rakazo/logging-missing/best-effort"` against that
  file's URL. The import has to be used: Vite drops a bare `import "…";` of a package that declares
  no side effects, and then nothing fails. Restore the file afterwards.
- **T5** (test lane, a scratch LXD VM that matches P2, never the live VM): plan section 11.2. It
  must pass before the first live run (P4).

## Plan follow-ups

Where the scripts are stricter than the wording of `docs/plans/self-host-vm-update.md`:

- Step 6: when the run continues after a cut-off run (the `deps-untrusted` mark was already there)
  and the fast-forward fails, the mark stays and the run exits 9 without a start. The plan clears
  the mark when `HEAD` is back on `OLD`, but `node_modules` is then whatever the cut-off run left.
- `--restore-db` sets the `.meta` database settings and comment on the temp database before the
  renames, not after: the end state is the same, the check covers them, and a failure there leaves
  the live database untouched. The temp, kept and safety-dump names use this run's stamp, so two
  restores of one dump never collide. The plan names no code for a rename that cannot be undone;
  it is exit 11, down.
- After the swap, the trap never starts the code the rollback began on (it would migrate the
  restored database again); only the rollback target starts.
