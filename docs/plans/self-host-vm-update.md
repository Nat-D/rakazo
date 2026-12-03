# Plan: a repeatable, checked update for Nat's self-hosted Rakazo VM

Status: proposed (revision 2), waiting for review and for Nat's decisions (section 16).
Date: 2026-12-03.
Scope: fork only (`Nat-D/rakazo`). Nothing in this plan goes to upstream `elie222/rakazo`.
Nothing here is live until Nat deploys it. Writing and merging the script is not a deploy. Running
it on the VM is a deploy.

**Changes since revision 1 (`af68083`), after two failed plan reviews:**

- Migrations: every start of the unit is a migration run, and this revision counts them. The
  automatic Vite-cache retry no longer happens when the start held back a deferred migration. The
  cache is cleared *before* the only start instead (section 7). Each restart that can migrate is
  listed in section 7.2 and in the risk table.
- The scripts copy themselves out of the checkout and re-exec before touching git (section 3.4).
- A new fork-only CI workflow runs T1–T3 on every pull request and push (section 11). The scratch-VM
  rehearsal (T5) is now a hard gate before the first live run (T6), and it must prove the
  code-only rollback and the database restore.
- The database backend is a hard P2 gate. The script supports exactly the backend P2 finds and
  refuses any other. It dumps the database `DATABASE_URL` names and never starts a second Postgres
  (sections 4 and 5).
- Tailscale Serve: stop and start already toggle it when `RAKAZO_DEV_TAILNET=1`. That is stated for
  phase 1, checked in P2, listed as a risk, and the script still never changes Serve itself
  (section 6).
- The database restore goes into a temporary database and is renamed into place (section 12).
- Foreign port holders are caught before the stop, so exit 6 is very unlikely; when it does happen,
  the operator is told what to do (section 3.1).
- Exit codes are made consistent, T0 also has a wall-clock time, `free`/`nproc` are a P2 gate, the
  `CLAUDE.md` citation is corrected, `RAKAZO_DEV_HOST` is checked, and delivery is split into
  three PRs (section 15).
- Decisions for Nat are down to three (section 16).

## 1. Problem

The live instance is the LXD VM `rakazo` on emilion. Its checkout is `/home/ubuntu/rakazo`, and it
runs as the ubuntu user's systemd `--user` unit `rakazo.service`. According to the fork's hub
instructions (the root `CLAUDE.md` in the hub's working directory, which is not tracked in this
repository), the unit starts Postgres with Docker Compose from `infra/compose` and then runs
`pnpm dev` (`scripts/dev.mjs`). Tailscale Serve publishes the web UI on the tailnet only. P2
(section 5) checks all of this on the VM before anything relies on it.

`pnpm dev` runs these services:

| Port | Service                                                                | Health                                                           |
| ---- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 5173 | `@rakazo/web`: the Vite **dev** server (`strictPort`; binds `RAKAZO_DEV_HOST`, default 127.0.0.1) | `GET /` returns 200 |
| 3100 | `@rakazo/api`: `tsx watch src/index.ts`                                | `GET /health` (liveness) and `GET /ready` (database reachable)   |
| 7091 | `@rakazo/sandbox-supervisor`: `tsx watch`                              | `GET /health`                                                    |
| none | `@rakazo/worker`: `tsx watch`                                          | heartbeat file `/tmp/rakazo-worker-health.json`                  |

The brief says the worker is on 7091. The code says otherwise: `DEFAULT_PORTS` in `scripts/dev.mjs`
gives 7091 to the sandbox supervisor, and the worker has no HTTP port.
`apps/worker/src/health.ts` writes `{ heartbeat: <epoch ms>, … }` to the heartbeat file every 30 s.
The smoke test checks all four services.

**Incident, 3 Dec 2026.** PR #7 (upstream merge, merge commit `1845de9`) added an import of
`@rakazo/logging/best-effort` to `packages/chat-ui/src/markdown-math.web.tsx`. At 15:24Z someone ran
`git pull --ff-only origin main`, `pnpm install --frozen-lockfile` and `pnpm db:generate` by hand.
Nobody restarted the service. The Vite dev server had been running since before the pull, and it
kept its old module-resolution state. For about 8 minutes, Nat's phone showed Vite's
`Failed to resolve import` overlay. Migrations were not applied either. `scripts/dev.mjs` runs
`pnpm db:migrate` once, before turbo starts the services, so new migrations only apply when the
unit restarts. At 15:32Z, `systemctl --user restart rakazo.service` fixed both problems.

Three more problems exist besides the missing restart:

- **Nothing checks an update.** There is no timer, cron job or git hook. Bots or people update by
  hand after a hub merge, each one slightly differently, and nobody confirms afterwards that the
  phone can load the app.
- **The running stack picks up new code partway through a manual update.** `tsx watch` restarts
  the api, worker and supervisor as soon as `git pull` changes their files. Vite applies HMR to the
  web app at the same moment. All of this happens before `pnpm install` and `db:generate` finish
  and before any migration runs. So for a while, new code runs against old `node_modules`, an old
  Prisma client and the old schema.
- **The VM's port block can move without anyone noticing.** `dev.mjs` picks the first free block of
  ports (5173/3100/7091, then 5183/3110/7101, and so on) unless `.env` sets `WEB_PORT` or
  `API_PORT`. If a process from the old run still holds 5173 when the new run starts, the new stack
  silently moves to 5183. Tailscale Serve keeps forwarding to 5173, so it serves a stale stack or
  nothing.

Goal: one checked-in command, run on the VM as ubuntu, that takes the VM from "main was merged" to
"the phone loads the new app" or exits with a clear failure. It takes a database backup first,
leaves the service running on every path but two named ones (exits 6 and 8), and comes with a
documented, rehearsed rollback.

## 2. What exists (read for this plan)

- `scripts/dev.mjs`:
  - Settings come from the process environment first, then `.env` (`setting()`); so the unit's
    `Environment=`/`EnvironmentFile=` override `.env`. `RAKAZO_DEV_RUN_WITH` re-runs `dev.mjs`
    under a secrets wrapper whose values win over `.env`.
  - **Database:** when `DATABASE_URL` is set, `dev.mjs` uses it (and `DATABASE_MIGRATION_URL` for
    migrations) and fails if it does not connect. When it is **not** set, `dev.mjs` starts or reuses
    its own container `rakazo-dev-postgres` with `docker run` (`postgres:18`, loopback port 54318,
    `--restart unless-stopped`, database `rakazo`), and without Docker it starts a local `pg_ctl`
    cluster on 54319. Neither of those is a Compose service.
  - Before turbo starts, it runs `generateClientIfStale` (mtime-based) and then
    `pnpm db:migrate` under the advisory lock `rakazo dev migrate`. **Every start is a migration
    run.**
  - It reads `origin/main` to find branch-only migrations, so the remote name matters (P1).
  - When `RAKAZO_DEV_TAILNET=1`, it runs `tailscale serve --bg --https=<web port> http://127.0.0.1:<web port>`
    after the migration, and `tailscale serve --https=<web port> off` from a `process.on("exit")`
    handler. **So every stop of the unit turns Serve off, and every successful start turns it on
    again.** A start that fails during migrate never turns it on.
- `packages/db/src/database/deferred-migrations.ts` (`deployMigrations`, called by
  `apps/api/src/cli/migrate-database.ts`): a migration whose first line is `-- deferred` is **held
  back the first time any migration run sees it and applied on the next run**. The first sighting
  is a row in `_deferred_migrations`; if the run fails, that row is deleted again. Only migrations
  present in the checkout's folder can be held or applied. `RAKAZO_DEPLOYED_MIGRATIONS` (read from
  the environment by the migrate CLI, which `dev.mjs` passes through) additionally holds any
  deferred migration the last deployed release did not contain. Nothing on the VM sets it today.
  After the deferral check, the migrate CLI provisions the runtime login and its grants on the
  `rakazo_app` role (`GRANT CONNECT ON DATABASE` included) when the runtime and migration URLs
  differ.
- `apps/web/vite.config.ts`: the dev server uses `strictPort: true` and
  `host: RAKAZO_DEV_HOST ?? 127.0.0.1`. `vite preview` binds **`0.0.0.0`**. The PWA plugin and
  build-id asset apply to `vite build` only; `src/pwa/register.ts` registers the service worker
  only in production builds.
- `apps/web/server/standalone-server.ts`: serves the built web app without Vite on `WEB_HOST`
  (127.0.0.1) and `WEB_PORT` (5173).
- `apps/api/package.json` and `apps/worker/package.json`: `build` (esbuild into `dist/`), `start`
  (`node --enable-source-maps dist/index.js`); the api also has `db:deploy`.
- `scripts/backup.sh` / `scripts/restore.sh`: built for the containerised Compose stack.
  `restore.sh` ends with `docker compose up -d` with no service named, which would start the
  Compose `api`, `worker` and `web` containers on 3100 and 5173. **Not safe on this VM.** The new
  scripts reuse their patterns (umask 077, no symlinks, credentials stay inside the container) but
  not the scripts.
- `infra/compose/docker-compose.postgres-host.yml`: publishes Compose Postgres on loopback for a
  host-side `pnpm dev`.
- CI: root `package.json` runs `node --test` only for `scripts/pnpm.test.mjs`,
  `scripts/setup-worktree.test.mjs` (in `test`) and `scripts/checks/*.test.mjs` (in `checks`);
  `vitest.config.ts` does not include `scripts/`. So a test file in `scripts/self-host/` runs
  nowhere unless something is added (section 11).

## 3. Approach

New fork-only files. Upstream has neither path, so upstream merges cannot conflict with them:

| File                                   | What it is                                                     |
| -------------------------------------- | -------------------------------------------------------------- |
| `scripts/self-host/update-vm.sh`       | The update. Bash, run inside the VM as ubuntu.                 |
| `scripts/self-host/rollback-vm.sh`     | The rollback, with the same safeguards.                        |
| `scripts/self-host/lib.sh`             | Shared bash: lock, re-exec, stop/start, port and backend checks, journal filter. |
| `scripts/self-host/smoke-dev.mjs`      | Crawls the dev server's module graph. Node, no dependencies.   |
| `scripts/self-host/env-probe.mjs`      | Answers yes/no questions about the effective settings without printing values (section 5). Node, no dependencies. |
| `scripts/self-host/README.md`          | The runbook: how to run, exit codes, rollback, recovery.       |
| `scripts/self-host/self-host.test.mjs` | T1–T3 (section 11).                                            |
| `.github/workflows/self-host.yml`      | Runs T1–T3 in CI (section 11).                                 |

That is eight new files, delivered over two PRs (section 15).

The update script **stops the unit before it changes the checkout**, backs up the quiescent
database, updates and installs, then starts the unit exactly once with
`systemctl --user restart rakazo.service`. The migration runs inside that start, as it does today.
After the start it runs a smoke test with timeouts and retries.

### 3.1 Sequence in `update-vm.sh`

Every step has a timeout. On failure the script prints which step failed and exits with the code
in section 3.3. It never prints `.env`, environment values, unit `Environment=` values or
connection strings.

0. **Preflight** (no changes yet; exit 2 on any failure):
   - Re-exec from a private copy (section 3.4).
   - Running as `ubuntu`, from `/home/ubuntu/rakazo`. `RAKAZO_UPDATE_ROOT` overrides the root for
     tests.
   - Exclusive lock: `flock -n ~/.local/state/rakazo-update/lock`, shared with `rollback-vm.sh`.
   - `systemctl --user` works. When started through `lxc exec rakazo -- sudo -u ubuntu -i`, set
     `XDG_RUNTIME_DIR=/run/user/$(id -u)` if unset, then check `systemctl --user cat rakazo.service`.
   - **Unit shape matches the config** (`~/.config/rakazo-update.conf`, written from P2): the
     unit's `ExecStart*` lines and `EnvironmentFile=` names (not values) hash to the value
     recorded in P2. A changed unit is refused until P2 is redone.
   - **Backend gate** (section 5, P2): `env-probe.mjs` confirms the configured backend still
     holds. Any mismatch is refused.
   - **Serve and bind gate:** `RAKAZO_DEV_TAILNET` and `RAKAZO_DEV_HOST` are in the state P2
     recorded (set or not; `RAKAZO_DEV_HOST`, when set, must be a loopback address).
     `WEB_PORT`/`API_PORT` match P2.
   - Branch `main` (`git symbolic-ref --short HEAD`; a detached `HEAD` left by a rollback is
     refused with a hint), and `git remote get-url origin` equals the configured URL (P1).
   - **No tracked changes:** `git status --porcelain --untracked-files=no` is empty. Untracked
     files (`.env`, `.env.bak-*`, `data/`, `backups/`) are never read, listed or changed. No
     `git clean`, `git stash -u` or `git checkout -- .`.
   - **Ports are ours:** every listener on 5173, 3100 and 7091 (`ss -ltnpH`) belongs to a PID whose
     `/proc/<pid>/cgroup` contains `rakazo.service`, or there is none. A foreign holder (another
     checkout's `pnpm dev`, a hand-started Vite) is refused *now*, while the service is still up,
     instead of being found after the stop.
   - Disk: warn below 5 GiB free, fail below 2 GiB.
1. **Record** `OLD=$(git rev-parse HEAD)` in the run log
   (`~/.local/state/rakazo-update/<UTC stamp>.log`, mode 0600) and in `last-run`.
2. **Fetch and pre-check** without touching the tree: `git fetch origin main`, then
   `git merge-base --is-ancestor HEAD origin/main` (not a fast forward → exit 3, nothing stopped).
   Compute `NEW=origin/main` and the deferral picture (section 7.1):
   - `NEW_DEFERRED`: migration folders new in `OLD..NEW` whose `migration.sql` starts with
     `-- deferred`. The start will hold these back.
   - `DUE_DEFERRED`: deferred migrations in `NEW`'s folder that are in `_deferred_migrations` but not
     in `_prisma_migrations`. The start will apply these.
   - If `OLD == NEW` (a repair run) and `DUE_DEFERRED` is not empty, exit 2 unless
     `--apply-deferred` is given: a repair restart right after an update would apply that
     update's deferred migration and end the window in which a code-only rollback is safe.
3. **Stop:** `systemctl --user stop rakazo.service`. Wait up to 30 s for 5173, 3100 and 7091 to be
   free. If a port is still held by a process in the unit's own cgroup, run
   `systemctl --user kill --signal=SIGKILL rakazo.service` (scoped to that unit, nothing else) and
   wait 10 s more. If anything still holds a port, print pid and command name, exit 6 (section 3.3).
   With `RAKAZO_DEV_TAILNET=1`, this stop has turned Serve off (section 6).
4. **Postgres is up** (section 4): check that the backend P2 recorded is running and is the same
   instance as before the stop. Never start a second Postgres.
5. **Back up** (section 4). Exit 4 if it fails.
6. **Update:** `git pull --ff-only origin main` (failure → exit 3).
7. **Install:** `pnpm install --frozen-lockfile`.
8. **Generate:** `pnpm db:generate`, every time (the `dev.mjs` mtime check can be defeated by a
   pull).
9. **Prepare the single start:** if `NEW_DEFERRED` is not empty, or `--clear-vite-cache` was
   given, delete the Vite dependency cache now (section 8), because there will be no retry.
10. **Start once:** record `T0_CURSOR` (`journalctl --user --show-cursor -n0`) and `T0_MS`
    (`date +%s%3N`), then `systemctl --user restart rakazo.service`. The unit is stopped, so this
    starts it; `dev.mjs` migrates and starts the services.
11. **Smoke** (section 9), with at most one retry under the rule in section 7.
12. **Summary** to stdout, also appended to the run log:

    ```
    rakazo update: OK            (or FAILED at <step>: <reason>)
    old HEAD   1845de91c  Merge upstream …
    new HEAD   abcdef012  …
    backend    compose postgres (matches DATABASE_URL host/port/db) ✓
    backup     /home/ubuntu/backups/rakazo/rakazo-20261203T152400Z-1845de91c.dump  (12.4 MiB, 214 TOC entries)
    migrations 2 new; held back: 20261203_drop_x (applies at the next start of any kind)
               applied now: 20261120_drop_y (held by an earlier run)
    restarts   1 (migration runs this update: 1)
    checks     unit active ✓  api /health ✓  /ready ✓  supervisor /health ✓  worker heartbeat ✓
               web / ✓  module graph 812 modules ✓  journal: 0 resolve errors ✓  ports in unit ✓
               serve: same as before stop ✓   tailnet reachability ✓ (informational)
    rollback   scripts/self-host/rollback-vm.sh   (code only; safe while "held back" above is not yet applied)
               database restore: see README (ask Nat)
    ```

**Failure after step 6 and before step 10** (install or generate fails): the tree is on `NEW`, no
start has happened since the stop, and the database is as the backup left it. The script rolls the
code back automatically: `git reset --keep OLD` (safe, the tree is clean), `pnpm install
--frozen-lockfile`, `pnpm db:generate`, one start, smoke. It exits 5 if `OLD` passes the smoke
test, 7 if `OLD` starts but fails it, 8 if the unit fails. The local `main` is back at `OLD`, and the
next run pulls again.

**Failure in step 10 or 11** (the unit started, so a migration ran): **no automatic code or
database rollback.** The script exits 7 or 8 and prints the rollback commands. Nat decides
(section 12).

**Any exit** goes through an `EXIT` trap: if the script stopped the unit and has not started it
again, the trap starts it (on `OLD`, since the tree has not moved or was reset). That start is a
migration run (section 7.2). The two exceptions:

- exit 6: starting would move the ports;
- exit 2 and exit 3 from step 2: nothing was stopped.

### 3.2 Why stop first, and why one start

- **Always start, always once.** A long-running Vite dev server can be stale after a workspace
  import changes, and whether a change needs a restart cannot be judged reliably. Restarting costs
  about a minute. Starting *more than once* per update is avoided because each start is a migration
  run (section 7).
- **Stop before pulling.** With `tsx watch` and Vite HMR, the running stack reacts to `git pull`
  immediately. Stopping first removes that window and makes the backup quiescent: nothing writes
  between the dump and the migration.
  - *Rejected:* pull and install while the service runs, then restart. Shorter downtime (about
    10 s against 1–2 min), but the stack runs half-updated in between, which is the incident's
    window.
  - *Rejected:* a second checkout switched over by symlink (blue/green). Two `node_modules`
    trees, a unit change, and `dev.mjs` would treat the second checkout as a worktree with its own
    port block and possibly a branch database.

### 3.3 Exit codes

One rule decides between the "down" and "degraded" codes: **6 and 8 mean the unit is not running;
7 means it is running but a check failed**, whichever step got there.

| Code | Meaning                                                    | Service state after exit         |
| ---- | ---------------------------------------------------------- | -------------------------------- |
| 0    | Updated (or repair run), started once (twice if the retry ran), smoke passed | running new code |
| 2    | Preflight refused: tracked changes, branch, remote, lock, disk, systemd, unit shape, backend, Serve/bind settings, foreign port holder, or a repair run with due deferred migrations | untouched |
| 3    | Not a fast forward (step 2), or the pull failed (step 6)   | running old code (untouched, or restarted by the trap) |
| 4    | Backup failed or was invalid                               | running old code (restarted by the trap) |
| 5    | Install or generate failed; rolled back to `OLD`, and `OLD` passed the smoke test | running old code |
| 6    | A port is still held after the stop and the unit-scoped kill | **down**; holder printed (below) |
| 7    | The unit is active, but a smoke check failed (on `NEW`, after the retry if one was allowed; or on `OLD` after exit-5 handling) | running, **degraded** |
| 8    | The unit failed to start, or went to `failed` or `inactive` during the smoke test | **down**; filtered journal lines (section 10) |

**Exits 6 and 8 leave the app down until a person acts.** There is no pager on this instance, so
the alert is the run itself: the script is only ever run by Nat or by a bot Nat asked to run it
(section 16), and the person or bot running it must relay a non-zero exit to Nat at once. The last
line printed for 6 and 8 starts with `RAKAZO IS DOWN:` and names the next command, so a bot can pass
it on unchanged. The script also writes `down-since` in `~/.local/state/rakazo-update/`, and the
next run of either script prints it first. With `RAKAZO_DEV_TAILNET=1`, Serve is off in both cases
(section 6).

For exit 6 specifically: the script kills only processes in `rakazo.service`'s own cgroup, through
`systemctl --user kill`, which cannot reach anything else. A holder outside the unit is never
killed: it could be another checkout or a person's session. Because preflight already refused
foreign holders while the service was up, exit 6 means something bound a port during the stop
window. The printed next step is: stop that process, then `systemctl --user start rakazo.service`.

### 3.4 The scripts never run from the checkout they change

`git pull` (step 6) and `git reset --keep OLD` (exit-5 handling, rollback) rewrite files in
`scripts/self-host/`. Bash reads a script incrementally, so a script that is rewritten while it
runs can execute half of each version. Both entry scripts therefore start with:

1. If `RAKAZO_SELF_HOST_COPY` is not set: create `~/.local/state/rakazo-update/run-<stamp>/`
   (mode 0700), copy `update-vm.sh`, `rollback-vm.sh`, `lib.sh`, `smoke-dev.mjs` and
   `env-probe.mjs` into it, and `exec` the copy with `RAKAZO_SELF_HOST_COPY=1` and the resolved
   repo root in `RAKAZO_UPDATE_ROOT`.
2. The whole body is a `main` function, and the last line is `main "$@"; exit $?`, so even the copy
   is parsed in full before it runs.

Consequence: an update runs the script version from `OLD`. A change to the scripts takes effect on
the next run. The copy directory is deleted on exit, except on failure, when it is kept beside the
run log so the run can be reproduced. The run logs and copies are pruned to the newest 20.

## 4. Database backend and backup

### 4.1 Backend: exactly one, the one P2 finds

The script supports **exactly one** backend: the one P2 finds on the VM, recorded as
`db_backend=` in the config. The implementation PR builds only that one, and preflight refuses any
other with exit 2. The two candidates:

- **`compose`**: `DATABASE_URL` is set, its host is loopback, and its port is the host port the
  Compose `postgres` service publishes (`docker compose … port postgres 5432`). Its database name
  equals the container's `POSTGRES_DB`. This is what the unit description suggests.
- **`managed`**: `DATABASE_URL` is unset everywhere `dev.mjs` looks, and `dev.mjs` uses
  `rakazo-dev-postgres` (port 54318, database `rakazo`, owner `rakazo`). If the unit *also*
  starts a Compose Postgres in this case, that Compose database is unused, and P2 reports it to Nat
  instead of backing it up.

Refused in all cases: the local `pg_ctl` cluster (no Docker), `RAKAZO_DEV_RUN_WITH` set (the script
cannot see what the wrapper adds), `DATABASE_MIGRATION_URL` naming a different host, port or
database than `DATABASE_URL`, and a non-loopback host.

`env-probe.mjs` makes those checks. It reads `.env` with a minimal parser, applies the unit's
environment over it the way `dev.mjs` does, and reads the unit's environment with
`systemctl --user show -p Environment` into memory, never to output. It parses the URLs with
`new URL()` and prints only fixed tokens such as `database_url=set host=loopback port=match
db=match migration_url=same`. Ports and database names are compared, not printed. It never prints
user names, passwords or URLs. T1 runs it with sentinel values and asserts that none of them
appear.

**Never a second Postgres.** Step 4 records the container ID of the backend
(`docker compose … ps -q postgres`, or `docker inspect -f '{{.Id}}' rakazo-dev-postgres`) in
preflight and checks it again after the stop. If the unit's stop also stopped Postgres (P2
records whether `ExecStop*` does), step 4 starts **that same container**, with the exact Compose
project and files P2 recorded (`up -d --wait postgres`, naming only `postgres`) or with
`docker start rakazo-dev-postgres`. A changed container ID, a second container listening on the
port, or a missing container is exit 4 (and the trap restarts the unit, which starts its own
Postgres the way it always has). The script never runs `docker run`.

### 4.2 Backup

- **Where:** `~/backups/rakazo/` (mode 0700), outside the checkout.
- **What:** the database `DATABASE_URL` names (section 4.1 checked it is the container's
  database). For `compose`: `docker compose … exec -T postgres sh -c 'exec pg_dump -Fc -U
  "$POSTGRES_USER" -d "$1"' sh "$DBNAME" > "$tmp"`, where `DBNAME` comes from `env-probe.mjs`
  through a 0600 temp file, never printed. A database name is not a secret, but it still stays out
  of output. For `managed`: `docker exec -i rakazo-dev-postgres pg_dump -Fc -U rakazo -d rakazo`
  (fixed development credentials from `dev.mjs`). Write to `.rakazo-<stamp>.dump.partial` with
  umask 077, rename after the checks.
- **Name:** `rakazo-<UTC yyyymmddTHHMMSSZ>-<OLD short sha>.dump`.
- **Check:** `pg_dump` exits 0, the file is non-empty, and `pg_restore --list` (inside the
  container) succeeds and lists `_prisma_migrations` data. Also saved next to the dump: a
  `.meta` file with the `_prisma_migrations` row count, `_deferred_migrations` names, extension
  list, and the catalog snapshot that section 12 compares after a restore. All of these are names and counts, never row data.
  Any failure → exit 4, partial files deleted.
- **Keep N:** newest `RAKAZO_UPDATE_KEEP_BACKUPS` (default 10) dumps matching exactly
  `rakazo-*.dump` (plus their `.meta`). Pruning runs only after the new dump passes, never deletes
  it, and touches nothing else.
- **Not covered:** `data/`. Code rollbacks and migrations do not change it. `scripts/backup.sh`
  stays the full backup for Nat to run separately.

## 5. Prerequisites before the first run (hard gates)

P1–P4 are checks Nat runs, or lets a bot run read-only, on the VM. Their answers go into the
non-secret `~/.config/rakazo-update.conf`. The script refuses to run (exit 2) while the file is
missing or incomplete. It has **no defaults** for the gated values.

- **P1, remote (D1).** The VM checkout tracks upstream `elie222/rakazo` `main` today (fork hub
  instructions, section 1; confirm with `git remote -v`). While that is true, `git pull origin main`
  pulls upstream, and the script does not exist on the VM. Before the first run, `origin` must
  point at `Nat-D/rakazo`, and the fork's `main` must be a fast forward of the VM's `HEAD`
  (`git fetch <fork> main && git merge-base --is-ancestor HEAD FETCH_HEAD`). Moving across is a
  one-time deploy by Nat.
- **P2, unit, backend and host facts.** Run `scripts/self-host/update-vm.sh --probe`. It changes
  nothing and prints only fixed tokens and names:
  - The unit: `ExecStart*`/`ExecStop*` command names, whether it runs Compose and with which files
    and project, `KillMode`, `TimeoutStopSec`, and `EnvironmentFile=` paths. The `Environment=`
    variable *names* only.
  - Backend tokens from `env-probe.mjs` (section 4.1), and which backend that implies. **If neither
    `compose` nor `managed` holds, stop here.** The update is not supported until Nat changes the
    setup.
  - Set or unset: `RAKAZO_DEV_TAILNET`, `RAKAZO_DEV_HOST` (and whether it is loopback), `WEB_PORT`,
    `API_PORT`, `RAKAZO_DEV_RUN_WITH`, `RAKAZO_DEPLOYED_MIGRATIONS`.
  - Serve: `tailscale serve status --json` reduced to the list of HTTPS ports and their
    `127.0.0.1:<port>` targets (no host names). Together with `RAKAZO_DEV_TAILNET`, this shows who
    owns Serve today (section 6).
  - Host size: `nproc`, `free -m` total and available, and swap. These are recorded, and D2 is
    decided on them (section 13).
  - Whether `ExecStop` stops Postgres.
- **P3, journal.** `journalctl --user -u rakazo.service -n 5` shows the unit's output. If user
  journals are not persisted, the script uses `journalctl _SYSTEMD_USER_UNIT=rakazo.service`; P3
  records which.
- **P4, rehearsal passed.** T5 (section 11) has passed on a scratch VM that matches the P2 answers:
  same backend and `RAKAZO_DEV_TAILNET` setting. The PR that records the T5 result is linked from
  the config file's comment. **No T6 before P4.**

## 6. Tailscale Serve

Facts, from `dev.mjs`, which apply to phase 1 as well as phase 2:

- **With `RAKAZO_DEV_TAILNET=1`:** `dev.mjs` owns Serve for the web port. Every stop turns it
  off; every successful start turns it on again after the migration. So the update (step 3 → step
  10), the cache retry, the exit-3/4/5 restarts on `OLD`, and the rollback all toggle Serve. During
  downtime the phone gets a Tailscale connection error, not a stale stack. **After exit 6 or exit
  8, Serve stays off** until the unit starts successfully. Today's manual restarts already behave
  this way.
- **Without it:** Serve was configured by hand (persistent `--bg`) and stays on. During downtime
  the phone gets a proxy error, and after exit 6 or 8 it keeps getting one.

The script **never runs `tailscale serve` or `tailscale funnel` with arguments that change
configuration**. It does not take over, pin or disable `dev.mjs`'s toggling. It only reads
`tailscale serve status --json`, before step 3 and after the smoke test. The smoke test fails
(exit 7) if the set of HTTPS ports and their loopback targets differs from before the stop.
Whether Serve should stay owned by `dev.mjs` or become a persistent, hand-made setting (so that a
failed start shows a proxy error rather than no service) is D3, Nat's decision. Phase 1 works
either way.

## 7. Migrations: every start is a migration run

### 7.1 Rule

`dev.mjs` migrates on every start, so the plan does not add a separate migrate step. Each start the
script causes is counted:

- **A start on `NEW` holds back `NEW_DEFERRED` and applies `DUE_DEFERRED`.** A *second* start on
  `NEW` would apply `NEW_DEFERRED`, ending the window in which `OLD` still works against the
  database. That window is what makes the code-only rollback safe.
- **A start on `OLD` can apply only deferred migrations in `OLD`'s folder.** It can never apply
  `NEW_DEFERRED`, because those folders are not in `OLD`'s checkout. It applies `OLD`'s own
  deferred migrations that an earlier run already saw. Any restart of the current release does the
  same today.

So the script keeps to **at most one start on `NEW` per update whenever `NEW_DEFERRED` is
non-empty**. When it is empty, a second start on `NEW` is a no-op for migrations: nothing was held,
so nothing new becomes due. That is the only case in which the cache retry is allowed.

The retry decision uses two signals, and either one blocks the retry:

- step 2's `NEW_DEFERRED`;
- the first start's own journal: any `Holding back until the next migration run:` line since
  `T0_CURSOR`. This catches a held migration step 2 could not predict, for example one whose
  first sighting was forgotten after a failed run.

When the retry is blocked, step 9 has already cleared the Vite cache before the single start, so
the retry would not add anything. A failing smoke test then exits 7 at once and prints:
"held-back deferred migration(s) <names>: a restart now applies them. Roll back code-only, or run
`update-vm.sh --clear-vite-cache --apply-deferred` to retry on `NEW`."

### 7.2 Every restart that is a migration run

| Restart | Code | Can it apply a deferred migration? |
| ------- | ---- | ---------------------------------- |
| Step 10, the single start | `NEW` | Applies `DUE_DEFERRED` (seen by an earlier run, listed in the summary); holds `NEW_DEFERRED`. |
| Cache retry (section 8) | `NEW` | Only allowed when nothing was held, so it applies nothing new. |
| Trap restart after exit 3 (step 6) or exit 4 | `OLD` | `OLD`'s own already-seen deferred migrations only. After exit 4 this happens **without a fresh backup**; the summary says so and names the previous dump. |
| Exit-5 automatic code rollback | `OLD` | Same as above (the backup exists). |
| `rollback-vm.sh` (code only) | `OLD` | Same as above. `NEW_DEFERRED` stays recorded as seen, so the **next** update to `NEW` or later applies it at its first start. The rollback summary says so. |
| `rollback-vm.sh --restore-db` | `OLD` | The restored database predates `NEW`, so `NEW_DEFERRED` is unseen again. |
| Repair run (`OLD == NEW`) | `NEW` | Applies `DUE_DEFERRED`; refused without `--apply-deferred` (step 2). |
| Manual restart, VM reboot, systemd restart-on-failure | current | Applies anything held. Unchanged from today and outside the script; the README says so. |

*Rejected:* holding the deferral across restarts with `RAKAZO_DEPLOYED_MIGRATIONS`. It would make
the hold depend on releases instead of runs, but it must reach `dev.mjs` through the unit's
environment (a drop-in or `EnvironmentFile` the script rewrites on each update). That is a unit
change, which is Nat's, and it moves deploy state into the unit. The phase-2 launcher sets it
naturally (section 13).
*Rejected:* an explicit `pnpm db:migrate` before the start. It is a second pass by construction.
*Rejected:* making `dev.mjs` skip its migrate. That changes an upstream file (section 14).

**This affects the first real run.** The deferred migration held at the 15:32Z restart on 3 Dec
2026 is already in `_deferred_migrations`. Any restart applies it, including T6. Step 2 lists it
under `DUE_DEFERRED`, and the backup precedes it.

## 8. Vite dependency cache

**Not cleared by default.** It is cleared:

- before the single start when `NEW_DEFERRED` is non-empty (step 9), because no retry is allowed
  then;
- before the start when `--clear-vite-cache` is given;
- as the single automatic retry when the module-graph or journal check fails **and** section 7.1
  allows a second start on `NEW`.

Clearing deletes `apps/web/node_modules/.vite` and the root `node_modules/.vite` if present, and
nothing else. The summary says when and why it happened.

Why not every time:

- The incident was not a dependency-cache problem. `@rakazo/logging/best-effort` is a workspace
  source import, which Vite transforms on request and never pre-bundles. The stale state lived in
  the long-running process, and a restart fixes it.
- Vite invalidates the pre-bundle cache itself when the lockfile, Vite config or `optimizeDeps`
  change, and `--frozen-lockfile` keeps dependency changes tied to lockfile changes.
- A cold optimise makes Vite more likely to re-optimise during the crawl (504
  `Outdated Optimize Dep`, handled in section 9), which makes the smoke test slower and noisier. The crawl
  warms the cache either way, so the phone's first load is not cold in either case.
- Clearing only on failure tells us when the restart alone was not enough.

## 9. Post-restart smoke test

Runs in this order and stops at the first failing group. Each check has its own timeout. The
overall deadline is `RAKAZO_UPDATE_SMOKE_TIMEOUT` (default 300 s), since the migration, tsx and
Vite's optimise all happen inside it.

1. **Unit active:** `systemctl --user is-active rakazo.service`, polled every 2 s. `failed` or
   `inactive` at any point during the smoke test → exit 8.
2. **API:** `curl -fsS --max-time 5 http://127.0.0.1:3100/health` → 200, retried every 3 s until
   the deadline (the migration runs before the api listens). Then `/ready` → 200.
3. **Supervisor:** `http://127.0.0.1:7091/health` → 200.
4. **Worker:** `/tmp/rakazo-worker-health.json` exists and its `heartbeat` (epoch ms) is greater
   than `T0_MS`, read with `node -e`. The journal cursor `T0_CURSOR` is used only for the journal
   scan; the heartbeat needs a wall-clock time.
5. **Ports in the unit:** for each of 5173, 3100 and 7091, the listening PID's
   `/proc/<pid>/cgroup` contains `rakazo.service`, and the listen address is loopback. This catches
   the silent move to 5183 and a `RAKAZO_DEV_HOST` that exposes 5173.
6. **Web root:** `GET http://127.0.0.1:5173/` → 200 with `<script type="module"`.
7. **Module graph** (`smoke-dev.mjs`): start at `/`, collect `<script type="module" src>` entries,
   fetch each, parse static imports, re-exports and `import("…")` specifiers, and queue every
   same-origin path (`/src/…`, `/@fs/…`, `/@id/…`, `/node_modules/.vite/deps/…`), breadth first,
   concurrency 8, guard at 5000 modules. Fails on any non-2xx response or a body containing
   `Failed to resolve import`, `Pre-transform error` or `does the file exist?`. A 504
   `Outdated Optimize Dep` is retried up to 3 times after 2 s, then the crawl restarts from `/`
   once. Fixed canaries (starting with
   `/@fs/home/ubuntu/rakazo/packages/chat-ui/src/markdown-math.web.tsx`) are always fetched. Output
   is one line per failing URL with the first 200 characters of the error. Module bodies are never
   printed. The crawl also warms Vite's caches for the phone.
8. **Journal scan:** `journalctl --user -u rakazo.service --after-cursor=<T0_CURSOR> -o cat` filtered
   with `grep -E 'Failed to resolve import|Pre-transform error|Internal server error|ERR_MODULE_NOT_FOUND|Cannot find module'`,
   after the crawl. Print the count and at most 5 lines, each cut to 200 characters.
9. **Migration status** from the same slice: `Holding back until the next migration run: …` →
   "held back"; Prisma's applied or "No pending migrations" lines → "applied". The
   `_prisma_migrations` row count before step 5 and after the smoke test goes in the summary. A
   failed migrate makes `dev.mjs` exit, so the unit fails (exit 8).
10. **Serve unchanged** (section 6): `tailscale serve status --json`, reduced to ports and loopback
    targets, equals the pre-stop reading. A difference → exit 7.
11. **Informational, non-fatal: tailnet reachability.** `curl -fsS --max-time 10` the Serve HTTPS
    host on the web port. Shown as ✓ or ⚠; no effect on the exit code.

If check 7 or 8 fails and section 7.1 allows it, the script retries once: stop, wait for ports,
clear the Vite cache, start (a migration run that applies nothing new), and run checks 1–10 again.
Otherwise, or if the retry fails too, the exit code follows section 3.3: 7 if the unit is up, 8 if
it is not.

## 10. Secrets and output hygiene

- Never `cat`, `source` or echo `.env`, and never print `systemctl show -p Environment` output.
  `env-probe.mjs` holds values in memory and prints fixed tokens only. Compose reads `.env` through
  `--env-file`. `pg_dump`/`psql` read credentials from the container's environment through
  single-quoted `sh -c '… "$VAR"'`. `set -euo pipefail`, never `set -x`.
- `.env.bak-*` files are never opened, listed, hashed or touched. Only T1 creates one, in a temp
  repo, to prove that.
- `pnpm install` and `db:generate` output goes to the run log (0600) and is shown, last 40 lines,
  only on failure.
- Journal output is only shown filtered and cut short. Exit 8 prints the last 50 journal lines
  since `T0_CURSOR` filtered for `error|Error|failed`, each cut to 200 characters.
- T1 seeds sentinel values into the fake `.env` and the fake unit environment, and asserts that
  none appear in stdout, stderr or the run log.

## 11. Testing

### 11.1 What runs the automated tests

T1–T3 live in `scripts/self-host/self-host.test.mjs` and run with `node --test`, using only Node
built-ins, bash, git, `flock` and shims. No `pnpm install` is needed. They run in a **new fork-only
workflow, `.github/workflows/self-host.yml`**, on every `pull_request` and on `push` to `main`, with
no path filter. It is one job on `ubuntu-latest` with checkout and `actions/setup-node` (the
repository's Node version), and its one step is
`node --test scripts/self-host/self-host.test.mjs`. It should take well under a minute.

- No path filter, because T3 must run on upstream-merge PRs, which touch `scripts/dev.mjs` and
  `packages/db/...` rather than `scripts/self-host/`.
- *Rejected:* a step in `ci.yml` or a `package.json` script. Both are upstream files, so every
  upstream merge could conflict, which section 14 rules out.
- *Rejected:* putting the test in `scripts/checks/` so that `pnpm checks` picks it up. That is an
  upstream directory with its own purpose (convention checks).
- Making the workflow a required status check on the fork is a repository setting for Nat. It is
  recommended, but the plan does not depend on it, because Nat reviews merge PRs anyway.

T4 and T5 run in the test lane, T6 and T7 on the VM.

### 11.2 Cases

- **T1, script logic.** Run `update-vm.sh` and `rollback-vm.sh` against a temp git repo with a temp
  bare remote, `RAKAZO_UPDATE_ROOT`, and a `PATH` of shims for `pnpm`, `systemctl`, `docker`,
  `journalctl`, `ss`, `curl`, `tailscale` and `date`. The shims record calls and return scripted
  results. Assert:
  - The call order matches section 3.1, including exactly one `restart` on the success path.
  - **Migration runs:** with a new `-- deferred` migration in `OLD..NEW`, the Vite cache is cleared
    *before* the single start, and a failing module-graph check exits 7 with **no second
    start**. The same holds when step 2 found none but the first start's journal contains
    `Holding back until the next migration run:`. With no deferred migrations, one retry happens:
    a cache clear, then a second start.
  - A repair run (`OLD == NEW`) with a due deferred migration exits 2 without `--apply-deferred`.
  - **Self-overwrite:** `NEW` replaces `update-vm.sh` and `lib.sh` with versions that `exit 99`
    and differ in length; the run still completes with `OLD`'s behaviour and exit 0. The same for
    `rollback-vm.sh` across `reset --keep`/`switch --detach`. A run started from the checkout
    re-execs from the copy directory (checked in the shim log).
  - **Backend gate:** for each refused setup (no `DATABASE_URL` while the config says `compose`;
    URL port not the published port; database name differs from `POSTGRES_DB`; migration URL
    names another database; `RAKAZO_DEV_RUN_WITH` set; non-loopback host) → exit 2 before any
    `stop`. A changed Postgres container ID after the stop → exit 4 and no `docker run`, ever.
  - **Ports:** a foreign holder before the stop → exit 2, no `stop`. A unit-cgroup holder after the
    stop → `systemctl --user kill` only, then success. A foreign holder appearing after the stop →
    exit 6, no start, a `RAKAZO IS DOWN:` last line, and `down-since` written.
  - **Serve:** the `tailscale` shim is only ever called with `status`/`serve status` arguments. A
    differing Serve reading after the start → exit 7.
  - Dirty tracked file → exit 2, nothing else runs. An untracked `.env.bak-x` → the run proceeds,
    and the file's hash is unchanged.
  - Not a fast forward → exit 3 before `stop`.
  - Empty dump, `pg_dump` failing, or `pg_restore --list` failing → exit 4, no partial file, one
    start on `OLD`.
  - `pnpm install` failing → exit 5, `HEAD == OLD`, then install, generate, one start and smoke.
    The same with `OLD`'s smoke failing → exit 7; with the unit failing → exit 8.
  - Worker heartbeat older than `T0_MS` → that check fails.
  - Retention keeps exactly N dumps, deletes only matching names, and never the new dump.
  - A second concurrent run → exit 2 (lock).
  - Sentinels in the fake `.env` and the fake unit environment never appear in any output or the
    run log, including `--probe` output.
- **T2, `smoke-dev.mjs`:** a Node HTTP fixture server. The cases: a clean graph passes; a 500 with
  `Failed to resolve import "@rakazo/logging/best-effort"` fails and names the URL; a 504
  `Outdated Optimize Dep` that clears on retry passes; a dynamic `import("/src/x.tsx")` target is
  crawled; the 5000-module guard trips cleanly; timeouts are honoured.
- **T3, contract pins** (read the repo): `DEFAULT_PORTS` is
  `{ web: 5173, api: 3100, supervisor: 7091 }`; `dev.mjs` contains `runPnpm(["db:migrate"]`, the
  `rakazo-dev-postgres` container name, the `setting()` precedence, and the
  `tailscale serve … off` exit handler; `DEFERRED_MIGRATION_MARKER === "-- deferred"` and the
  `Holding back until the next migration run:` log text; `/health` and `/ready` in
  `apps/api/src/http/health.ts`; `WORKER_HEALTH_FILE` and the `heartbeat` field; the supervisor's
  `/health`; the `RAKAZO_DEV_HOST` default in `vite.config.ts`; the `type="module"` entry in
  `apps/web/index.html`; the canary file exists.
- **T4, real dev server** (test lane, no Docker): `pnpm install`, start only
  `pnpm --filter @rakazo/web dev`, run `smoke-dev.mjs`: it passes. Add an import of a nonexistent
  workspace subpath to a chat-ui file in the scratch checkout: it fails with
  `Failed to resolve import`. This reproduces the incident.
- **T5, scratch-VM rehearsal** (test lane, never the live VM; **P4, a hard gate for T6**). The
  scratch LXD VM matches P2: same `--user` unit shape, same backend (`compose` with the host
  overlay, or `managed`), and the same `RAKAZO_DEV_TAILNET` setting. Tailscale is a recording
  shim on the unit's `PATH`, so real Serve is never touched. Start from a fork clone at `1845de9~1`
  and seed data through the app. Then:
  1. `update-vm.sh` to `1845de9`, then to a commit that adds a `-- deferred` migration (a
     throwaway test commit in the scratch clone). Expect exit 0, the held-back migration in the
     summary, a dump plus `.meta`, and exactly one migration run in the journal.
  2. **Code-only rollback on a migrated database.** Run `rollback-vm.sh`. Prisma `migrate deploy`
     on `OLD` now sees `_prisma_migrations` rows whose folders `OLD` lacks. Expected (to be
     confirmed here): it applies nothing, warns at most, and exits 0. Record the observed output in
     the README. **If it fails instead, the code-only rollback is not offered.** The README and the
     summary say "rollback needs `--restore-db`", and that result goes back to Nat before T6.
     Also expect the smoke test to pass on `OLD`, no branch database (a detached `OLD` has no
     migrations missing from `origin/main`), and the rollback summary to say that the held
     migration will apply at the next update's start.
  3. **Restore** (PR B): `rollback-vm.sh --restore-db --yes-lose-writes-since <stamp>`. Expect
     the catalog snapshot (section 12) to match the dump's `.meta`, `_prisma_migrations` back to
     its pre-update count, `/ready` → 200 (the runtime login works), a login and one read in the
     app, and the original database kept under its `_prerollback_<stamp>` name.
  4. Each forced failure from T1, on the real stack: exits 3, 4, 5, 6 (a listener started on 5173
     during the stop), 7 and 8. Check the service and shim-Serve state after each.
  5. The phase-2 memory and build numbers, if D2 is (b) or (c).
- **T6, first live run (Nat), only after P1–P4.** Nat runs `update-vm.sh`, reads the summary, and
  opens the app on the phone. This is the deploy. No session does it.
- **T7, rollback drill (Nat, optional).** `rollback-vm.sh` right after T6, then `update-vm.sh`
  again. Note that the re-update applies anything T6 held back (section 7.2).

Until T5 step 2 passes, nothing in this plan, the README or a summary may say that the code-only
rollback works. The same applies to the restore until T5 step 3 passes.

## 12. Rollback (`scripts/self-host/rollback-vm.sh`)

Inputs: `last-run` (gives `OLD` and the dump) or `--to <sha> --dump <path>`. Same lock, re-exec,
preflight, backend gate and secret rules as the update.

**Code-only rollback** (default; PR A). Use it when the new code is broken and the database is
fine. It is safe while the update's held-back migrations have not been applied, which is exactly
what section 7 protects. It also depends on the T5 step 2 result.

1. Read Serve, stop the unit, wait for ports (same as update steps 3–4).
2. `git switch --detach OLD`. The next `update-vm.sh` refuses until someone runs
   `git switch main`, so the bad commit is not pulled again without anyone noticing.
3. `pnpm install --frozen-lockfile`, `pnpm db:generate`.
4. One start, then the full smoke test (section 9; no cache retry).

**Code and database rollback** (`--restore-db --yes-lose-writes-since <stamp>`; PR B, gated on T5
step 3). Use it when a migration damaged data or `OLD` cannot run on the migrated schema. Writes
since the update are lost.

1. Stop the unit and check the backend (as above).
2. Safety dump of the current database to `~/backups/rakazo/pre-rollback-<stamp>.dump`, with the
   section 4 checks. Never pruned automatically.
3. Inside the Postgres container, as the superuser the container was created with, connected to
   the `postgres` maintenance database:
   - `CREATE DATABASE "<db>_restore_<stamp>" OWNER <owner>`, where the owner is read from
     the current database's `pg_database.datdba`, not assumed;
   - `pg_restore --exit-on-error --single-transaction --no-owner --role=<owner> -d
     "<db>_restore_<stamp>"` from the dump. With `--no-owner`, every object is owned by the
     database owner, as the migrations created them. T5 confirms this matches the snapshot;
   - verify the temp database: `_prisma_migrations` row count and the catalog snapshot (extensions,
     schemas, owners of tables and sequences, and `rakazo_app` table, sequence and default
     privileges) equal the dump's `.meta`;
   - only then, in one session: `ALTER DATABASE "<db>" RENAME TO "<db>_prerollback_<stamp>"`
     (after `pg_terminate_backend` for that database; the unit is stopped), and
     `ALTER DATABASE "<db>_restore_<stamp>" RENAME TO "<db>"`. Then re-apply
     `ALTER DATABASE … SET` settings and the database comment, if `.meta` recorded any; a dump
     restored without `--create` does not carry them.
4. Code-only steps 2–4. The start's migrate runs `provisionRuntimeRole`, which grants
   `CONNECT` on the (new) database and the `rakazo_app` grants again. T5 step 3 proves that the
   runtime login works afterwards.

If any step before the renames fails, the live database is untouched. The temp database is
dropped, and the script starts the unit on whatever code it was on before the rollback began and
exits non-zero. If the second rename fails, the script renames the first back. The previous
database is **kept** as `<db>_prerollback_<stamp>`. The script prints its name and the `DROP
DATABASE` command for Nat, and never drops it. `dev.mjs`'s branch-database pruning only drops
databases carrying its branch comment, so it leaves this one alone (T3 pins that query).

*Rejected:* drop, recreate and restore in place (revision 1). A failed restore leaves an empty
database and the app down, and recovery needs a second restore under pressure.
*Rejected:* `pg_restore --clean` into the live database. It can partly apply, it does not remove
objects created after the dump, and extension handling is fragile.
`scripts/restore.sh` is not used: it expects a plain SQL dump and an empty database, and its final
`compose up -d` would start the containerised services on the same ports.

## 13. Option: serve a production build instead of `pnpm dev`

Measured in the hub container (24 cores, 30 GB RAM). These numbers are an upper bound on speed and
say little about the VM:

| Step                                                         | Wall time | Peak RSS (node processes) |
| ------------------------------------------------------------ | --------- | ------------------------- |
| `pnpm --filter @rakazo/web build` (lingui extract + `vite build`) | 14 s  | about 2.0 GB              |
| `turbo build --filter=@rakazo/api --filter=@rakazo/worker` (with deps) | 29 s | about 1.4 GB       |
| `apps/web/dist` size                                          | 52 MB (with sourcemaps) |             |

**The D2 decision uses P2's `nproc` and `free -m`, not these figures.** Rule: with less than
3 GiB available after the dev stack is stopped, or no swap and 4 GiB total or less, production builds on the VM are
not recommended. Build elsewhere, or stay on phase 1. Otherwise expect roughly 1–3 minutes of
builds per update at about 2–2.5 GB peak, run one after the other. T5 step 5 measures it on a VM
of the same size.

What production mode changes, briefly. Phase 2 gets its own plan PR.

- **Unit.** `ExecStart` runs a fork-only launcher (`scripts/self-host/start-prod.mjs`) that
  migrates once with the built CLI (and can set `RAKAZO_DEPLOYED_MIGRATIONS` from the previous
  release, holding deferrals across restarts; section 7.2), then starts api, worker, supervisor
  and the standalone web server. The unit edit is Nat's.
- **Web server.** The standalone server binds `127.0.0.1:5173`. `vite preview` binds `0.0.0.0`
  and would need `--host 127.0.0.1`. Either way Serve's target is unchanged.
- **Serve.** The launcher must not take over `tailscale serve` silently. Who owns it is D3.
- **Environment.** The launcher must derive `WEB_ORIGIN`, `BETTER_AUTH_URL`, `API_PROXY_TARGET`,
  `SANDBOX_SUPERVISOR_URL` and the tailnet host as `dev.mjs` does. `NODE_ENV=production` may
  change cookie and CSP behaviour, which is rehearsed first.
- **Service worker.** Production registers `/sw.js`. The phone starts faster and survives brief API
  restarts. After an update, an open tab keeps the old build until the build-id handshake reloads
  it, and the asset archive (`asset-archive/`) must persist. Switching back to dev mode leaves a
  service worker on the phone that needs "clear site data". That must be documented before
  switching.
- **Update script.** It gains a build step between generate and start; a failed build is handled
  like an install failure (exit 5). The module-graph crawl becomes a fetch of `index.html` plus its
  `/assets/*.js`, since the build has already resolved every import.

**Recommendation: phase 2 later, if P2's numbers allow it.** Phase 1 closes the incident class.
Production mode needs a unit change, a launcher that copies `dev.mjs`'s environment handling, and
a service worker that is hard to undo on the phone. It is still the right end state: a build fails
*before* the start on exactly the kind of error that reached Nat's phone. Phase 3 (build into a
second directory before stopping, so downtime is one restart) only if phase 2's downtime matters.

## 14. Fork-only, small and isolated

- New files only: `scripts/self-host/*` and `.github/workflows/self-host.yml`, plus this plan. No
  upstream file changes: not `scripts/dev.mjs`, `scripts/backup.sh`, `scripts/restore.sh`, the
  Vite config, any `package.json`, `ci.yml`, or `docs/self-host*.md`.
- Upstream behaviours the scripts depend on are pinned by T3, so drift fails the merge PR's CI
  instead of the VM.
- Nothing is proposed upstream. No timer, cron job or git hook is added.

## 15. Delivery: three PRs

- **PR A (implementation):** `update-vm.sh`, `lib.sh`, `env-probe.mjs` (including `--probe`),
  `smoke-dev.mjs`, the **code-only** `rollback-vm.sh`, README, T1–T3 and the workflow. The README
  says the database restore is manual for now: the dump exists, and a restore is Nat's decision,
  carried out by hand with Nat.
- **PR B (implementation):** `rollback-vm.sh --restore-db` (section 12) with its T1 cases and T5
  step 3. It merges only after T5 step 3 passes.
- **PR C (plan only):** phase 2 production mode, after phase 1 has run cleanly a few times and
  only if D2 says so.

Why split there and not elsewhere:

- The restore is the only destructive code in this plan, and it needs its own proof (T5 step 3). It
  should not delay the fix for the incident class, and it should get a review of its own.
- The code-only rollback stays in PR A. It reuses every step of the update (stop, ports, install,
  generate, one start, smoke), adds about 30 lines, and T6 should not happen without a rehearsed
  way back. Splitting it out would make the first live run rely on an untested manual procedure.
- *Against splitting at all:* one review would see the whole lifecycle. But section 12 is already
  specified here, so PR B's design is reviewed now and only its implementation later.

## 16. Decisions for Nat

Only three. Other choices are fixed in the design: who may run the script (Nat, or a bot that Nat
told to run it for a specific merge), and no automatic rollback once a start has happened (exit
7/8: Nat decides).

- **D1, which remote the VM tracks.** (a) Point `origin` at `Nat-D/rakazo` (recommended: the
  script pulls the fork's reviewed `main`, where the script lives, and `dev.mjs` compares
  migrations against the same `origin/main`). (b) Keep upstream `origin` and add a `fork` remote.
  `dev.mjs` would then compare against upstream's `origin/main` and could give the VM a branch
  database, so (b) is not workable without upstream changes. Either way, the switch is a one-time
  deploy by Nat (P1).
- **D2, dev server or production build.** (a) Phase 1 only. (b) Phase 1 now, then phase 2 via PR C,
  if P2's `nproc`/`free` pass the section 13 rule (recommended). (c) Production mode right away (not
  recommended: no rehearsal, unit change and service worker at once).
- **D3, who owns Tailscale Serve.** Today P2 shows either (a) `dev.mjs` with
  `RAKAZO_DEV_TAILNET=1`: Serve is off during every update and stays off after exit 6/8, or (b) a
  persistent hand-made Serve: the phone sees a proxy error while the app is down. Phase 1 changes
  neither and works with both; the script never changes Serve. The decision is whether to keep the
  current owner (recommended for phase 1), and, for phase 2, who sets Serve up under the
  production launcher. Any change to Serve is made by Nat.

## 17. Risks and containment

| Risk | Containment |
| ---- | ----------- |
| A held-back deferred migration is applied early, ending the safe code-only rollback window | At most one start on `NEW` while anything is held (section 7.1). No cache retry when step 2 or the first start's journal shows a held migration; the cache is cleared before the single start instead. Repair runs with due deferred migrations need `--apply-deferred`. T1 asserts that no second start happens. |
| Restarts that are migration runs (section 7.2): step 10's start, the cache retry, the trap restart after exit 3/4, the exit-5 rollback, `rollback-vm.sh`, a repair run, manual restarts, reboots | Each is listed in section 7.2 with what it can apply. Restarts on `OLD` cannot apply `NEW`'s deferred migrations. The exit-4 restart runs without a fresh backup, and the summary names the previous dump. Manual restarts and reboots are outside the script and unchanged from today; the README says so. |
| A code-only rollback's `OLD` cannot migrate against a database migrated by `NEW` | T5 step 2 must pass before T6 (P4). If it fails, the code-only rollback is not offered and Nat is told before T6. |
| Script rewritten mid-run by `git pull` or `reset --keep` | It runs from a private copy, with the body in `main` (section 3.4). T1 tests it. |
| Wrong database backed up, or a second Postgres started | P2 backend gate plus a check on every run (section 4.1). The dump targets the database `DATABASE_URL` names. The container ID is checked across the stop, and the script never runs `docker run`. |
| Tailscale Serve toggled off by stop and on by start (`RAKAZO_DEV_TAILNET=1`); off after exit 6/8 | Documented (section 6). P2 records the owner. Serve is read before and after, and a difference is exit 7. The script never changes Serve. Changing ownership is D3. |
| App down after exit 6 or 8 | Exit 6 is made unlikely by the preflight port check while the unit is still up. The unit-scoped kill handles the unit's own leftovers. `RAKAZO IS DOWN:` is the last line, `down-since` is recorded, and the runner relays it to Nat (section 3.3). |
| Restore leaves an empty or broken database | Restore into a temp database, verify, then rename. The old database is kept. PR B is gated on T5 step 3 (section 12). |
| Script deletes or changes untracked files (`.env`, `.env.bak-*`, `data/`) | Only `status --untracked-files=no`, `pull --ff-only`, `reset --keep` and `switch --detach` on a clean tree. No `clean`, `stash -u` or `checkout -- .`. T1 hashes an untracked file before and after. |
| A secret leaks into output or logs | No `set -x`. `env-probe.mjs` prints fixed tokens only, and credentials stay in the container environment. The journal is shown only filtered and cut short. T1 has sentinel tests, including `--probe`. |
| Ports move to 5183, or `RAKAZO_DEV_HOST` exposes 5173 | Preflight and P2 check the settings. The post-start check requires a loopback listener in the unit's cgroup on 5173/3100/7091. |
| Backup unusable | `pg_restore --list` check, non-empty file, atomic rename, `.meta` snapshot. T5 restores one. |
| Disk fills with dumps or run copies | Keep N dumps (default 10) and 20 run logs and copies, plus the disk preflight. |
| Two bots update at once | `flock`, shared by both scripts. |
| Upstream renames something the scripts rely on | T3 pins run in `self-host.yml` on every PR, including upstream merges. |
| VM still tracks upstream | P1, and preflight checks the origin URL (exit 2). |
| Long downtime | About 1–2 min, a single-user instance; phase 3 exists if this matters. |
