# Plan: a repeatable, checked update for Nat's self-hosted Rakazo VM

Status: proposed, waiting for review and for Nat's decisions (section 15).
Date: 2026-12-03.
Scope: fork only (`Nat-D/rakazo`). Nothing in this plan goes to upstream `elie222/rakazo`.
Nothing here is live until Nat deploys it. Writing and merging the script is not a deploy. Running
it on the VM is a deploy.

## 1. Problem

The live instance is the LXD VM `rakazo` on emilion. Its checkout is `/home/ubuntu/rakazo`, and it
runs as the ubuntu user's systemd `--user` unit `rakazo.service`. The unit starts Postgres with
Docker Compose from `infra/compose`, then runs `pnpm dev` (`scripts/dev.mjs`). Tailscale Serve
publishes the web UI on the tailnet only.

`pnpm dev` runs these services:

| Port | Service                                                                | Health                                                           |
| ---- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 5173 | `@rakazo/web`: the Vite **dev** server (`strictPort`, binds 127.0.0.1) | `GET /` returns 200                                              |
| 3100 | `@rakazo/api`: `tsx watch src/index.ts`                                | `GET /health` (liveness) and `GET /ready` (database reachable)   |
| 7091 | `@rakazo/sandbox-supervisor`: `tsx watch`                              | `GET /health`                                                    |
| none | `@rakazo/worker`: `tsx watch`                                          | heartbeat file `/tmp/rakazo-worker-health.json`                  |

The brief says the worker is on 7091. The code says otherwise: `DEFAULT_PORTS` in `scripts/dev.mjs`
gives 7091 to the sandbox supervisor, and the worker has no HTTP port.
`apps/worker/src/health.ts` writes a heartbeat file every 30 s, and `apps/worker/src/health-check.ts`
checks that it is fresh. The smoke test checks all four services.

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
"the phone loads the new app" or exits with a clear failure. It always leaves the service running,
always takes a database backup first, and comes with a documented rollback.

## 2. What exists (read for this plan)

- `scripts/dev.mjs`: before it starts turbo, it connects to `.env`'s `DATABASE_URL` (or its managed
  container), runs `generateClientIfStale` (only when the schema is newer than the generated
  client), and runs `pnpm db:migrate` under the advisory lock `rakazo dev migrate`. It reads
  `origin/main` to find branch-only migrations, so the remote name matters (section 5, P1). When
  `RAKAZO_DEV_TAILNET=1`, it also runs `tailscale serve --bg --https=<web port>` on start and
  `... off` on exit.
- `apps/api/src/cli/migrate-database.ts` → `deployMigrations` in
  `packages/db/src/database/deferred-migrations.ts`: a migration whose first line is `-- deferred` is
  **held back the first time any migration run sees it and applied on the next run**. The first
  sighting is recorded in the `_deferred_migrations` table. A run can also be passed
  `RAKAZO_DEPLOYED_MIGRATIONS` to require that the previous release already contained the
  migration. `dev.mjs` does not set this.
- `apps/web/vite.config.ts`: the dev server uses `strictPort: true` and host `127.0.0.1`.
  `vite preview` binds **`0.0.0.0`**. The PWA plugin (`server/pwa-plugin.ts`) and the build-id asset
  apply to `vite build` only. `src/pwa/register.ts` registers the service worker only in production
  builds.
- `apps/web/server/standalone-server.ts`: serves the built web app without Vite. It uses the same
  middleware and API proxy as `vite preview`, but listens on `WEB_HOST` (127.0.0.1) and `WEB_PORT`
  (5173).
- `apps/api/package.json` and `apps/worker/package.json`: `build` runs `scripts/build-server.mjs`
  (esbuild) into `dist/`. `start` runs `node --enable-source-maps dist/index.js`. The api also has
  `db:deploy`, which runs the built migrate CLI.
- `scripts/backup.sh` / `scripts/restore.sh`: plain-SQL dump plus a `data/` tarball into
  `<repo>/backups/<stamp>`. They are built for the containerised Compose stack. `restore.sh` ends
  with `docker compose up -d` with no service named, which would start the Compose `api`, `worker`
  and `web` containers on 3100 and 5173. **They are not safe to use as they are on this VM**, where
  those services run on the host under `pnpm dev`. The new scripts reuse their careful patterns
  (umask 077, no symlinks, `compose exec` so credentials stay inside the container) but not the
  scripts themselves.
- `infra/compose/docker-compose.postgres-host.yml`: the overlay that publishes Compose Postgres on
  loopback for a host-side `pnpm dev`. The VM's unit probably uses it. This must be confirmed (P2).
- `docs/self-host-upgrading.md`: "Source checkouts … pull, rebuild …, run `pnpm db:migrate`, then
  restart API and worker." The new procedure is a stricter, scripted version of this for the VM.

## 3. Approach

Add three new files under a new fork-only directory, `scripts/self-host/`:

| File                                 | What it is                                                     |
| ------------------------------------ | -------------------------------------------------------------- |
| `scripts/self-host/update-vm.sh`     | The update. Bash, run inside the VM as ubuntu.                 |
| `scripts/self-host/rollback-vm.sh`   | The documented rollback, as a script with the same safeguards. |
| `scripts/self-host/smoke-dev.mjs`    | The post-restart web check: crawls the dev server's module graph. Node with no dependencies. |
| `scripts/self-host/README.md`        | The runbook: how to run, exit codes, rollback, recovery.       |

Plus a test file, `scripts/self-host/update-vm.test.mjs` (section 10).

The update script **stops the unit before it changes the checkout**, backs up the quiescent
database, updates and installs, then **always** starts the unit through
`systemctl --user restart rakazo.service`. Migrations run inside that start, as they do today. After
the start it runs a smoke test with timeouts and retries.

### 3.1 Sequence in `update-vm.sh`

Every step has a timeout. On failure the script prints which step failed and exits with that step's
code (section 3.3). It never prints `.env`, environment values or connection strings.

0. **Preflight** (no changes yet; exit 2 on failure):
   - Running as `ubuntu`, from `/home/ubuntu/rakazo`. The script resolves its own repo root, and
     `RAKAZO_UPDATE_ROOT` can override it for tests.
   - Takes an exclusive lock: `flock -n ~/.local/state/rakazo-update/lock`. A second bot running at
     the same time gets exit 2.
   - `systemctl --user` works. If the script was started through `lxc exec rakazo -- sudo -u ubuntu
     -i`, it sets `XDG_RUNTIME_DIR=/run/user/$(id -u)` when that is unset, then checks
     `systemctl --user cat rakazo.service`.
   - Expected branch and remote: `git symbolic-ref --short HEAD` is `main` (a detached HEAD left by
     a rollback is refused, with a hint), and `git remote get-url origin` matches the expected URL
     (P1).
   - **No tracked changes:** `git status --porcelain --untracked-files=no` is empty. Untracked files
     (`.env`, `.env.bak-*`, `data/`, `backups/`) are ignored. The script never runs `git clean`,
     `git stash -u`, `git checkout -- .` or anything else that touches untracked files.
   - Enough disk for a dump plus an install (warn below 5 GiB free, fail below 2 GiB).
1. **Record** `OLD=$(git rev-parse HEAD)` in the run log
   (`~/.local/state/rakazo-update/<UTC stamp>.log`, mode 0600) and in
   `~/.local/state/rakazo-update/last-run`. The rollback reads both.
2. **Fetch and pre-check** without touching the tree: `git fetch origin main`, then
   `git merge-base --is-ancestor HEAD origin/main`. If that fails, the update would not be a fast
   forward: exit 3 before stopping anything. The script computes `NEW=origin/main` and the
   migration folders new in `OLD..NEW`, and marks which of them start with `-- deferred`. It also
   lists deferred migrations from earlier updates that `_deferred_migrations` shows as already
   seen. This next start will apply those. If `OLD == NEW`, the script still continues: the restart
   and smoke run anyway, and serve as a "repair" run.
3. **Stop** the service: `systemctl --user stop rakazo.service`. Then wait until 5173, 3100 and 7091
   are free (up to 30 s). If they are not, list the processes still holding them (pid and command
   name only) and exit 6 without changing anything. The unit's `KillMode` is the default,
   `control-group`, so this should not happen, but it is the case that moves the ports (section 1).
4. **Make sure Postgres is up** with the same Compose files the unit uses (P2):
   `docker compose --env-file .env -f … up -d --wait postgres`. It names `postgres` only and never
   starts the Compose `api`, `worker` or `web` services.
5. **Back up** (section 4). Exit 4 if the backup fails. Nothing has changed yet, so the trap starts
   the service again on the old code.
6. **Update:** `git pull --ff-only origin main`. Step 2 checked this already, but it can still fail,
   for example if main moved again; on failure → exit 3, and the trap restarts the old code.
7. **Install:** `pnpm install --frozen-lockfile`.
8. **Generate:** `pnpm db:generate`. This runs every time. Do not rely on the mtime check in
   `dev.mjs`, which a `git pull` can defeat.
9. **Restart, always:** `systemctl --user restart rakazo.service`. The unit is stopped at this point,
   so this starts it. Record the start time `T0` as the monotonic journal cursor
   (`journalctl --user --show-cursor -n0`) taken just before the call. `dev.mjs` then runs the
   migration under its advisory lock and starts the services.
10. **Smoke** (section 6).
11. **Summary** to stdout, also appended to the run log:

    ```
    rakazo update: OK            (or FAILED at <step>: <reason>)
    old HEAD   1845de91c  Merge upstream …
    new HEAD   abcdef012  …
    backup     /home/ubuntu/backups/rakazo/rakazo-20261203T152400Z-1845de91c.dump  (12.4 MiB, 214 TOC entries)
    migrations 2 new (1 deferred, held until next restart); applied by start-up migrate: OK
    checks     unit active ✓  api /health ✓  api /ready ✓  supervisor /health ✓  worker heartbeat ✓
               web / ✓  module graph 812 modules ✓  journal: 0 resolve errors ✓  ports 5173/3100/7091 in unit ✓
    rollback   scripts/self-host/rollback-vm.sh            (code only)
               scripts/self-host/rollback-vm.sh --restore-db   (code + database)
    ```

**Failure after step 6 and before step 9** (install or generate fails): the tree is on `NEW`, the
database is untouched, and the service is stopped. The script then **rolls the code back
automatically**: `git reset --keep OLD`, which is safe because preflight showed no tracked changes,
followed by `pnpm install --frozen-lockfile`, `pnpm db:generate`, a restart and the smoke test. It
exits 5 ("update failed, back on OLD"). This rollback is automatic because no migration has run, so
returning to `OLD` loses nothing. The local `main` then points at `OLD` again, and the next run pulls
again.

**Failure in step 9 or 10** (the stack started, so migrations may have run): **no automatic
rollback.** The script exits 7 and prints the rollback commands. A DB restore throws away writes,
and only Nat should decide to do that (D4).

**Any exit** goes through an `EXIT` trap. If the script stopped the unit and has not started it
again, the trap runs `systemctl --user restart rakazo.service`. The service is never left stopped.
The only exception is exit 6 (ports busy), because a start then would move the ports; the trap
prints this.

### 3.2 Why stop first, and why "restart always"

- **Restart always.** The incident shows that a long-running Vite dev server can be stale after a
  workspace import changes. Whether a given change needs a restart cannot be judged reliably: a
  "web-only" change can add a workspace import, a dependency or a `define`. Restarting costs about
  a minute. The script does not try to be clever here.
- **Stop before pulling, not just restart after.** With `tsx watch` and Vite HMR, the running stack
  reacts to `git pull` immediately: it restarts api, worker and supervisor on new code before
  install, generate and migrate have finished. Stopping first removes that window. It also makes
  the backup quiescent: nothing writes between the dump and the migration, so a restore loses no
  writes made by the old code.
  - *Rejected:* pull and install while the service runs, then restart. This gives shorter downtime
    (about 10 s against about 1–2 min), but the stack runs half-updated in between, which is the
    window the incident showed.
  - *Rejected:* a second checkout or worktree, switched over by symlink (blue/green). It would mean
    two `node_modules` trees and a change to the unit's working directory. `dev.mjs` would also treat
    the second checkout as a worktree with its own port block and possibly a branch database.
    Too much change for a single-user instance.

### 3.3 Exit codes

| Code | Meaning                                                    | Service state after exit         |
| ---- | ---------------------------------------------------------- | -------------------------------- |
| 0    | Updated (or already current), restarted, smoke passed      | running new code                 |
| 2    | Preflight refused (tracked changes, branch or remote, lock, disk, systemd) | untouched              |
| 3    | Not a fast-forward, or the pull failed                     | running old code (restarted)     |
| 4    | Backup failed or was invalid                               | running old code (restarted)     |
| 5    | Install or generate failed; code rolled back automatically | running old code                 |
| 6    | Ports still held after stop                                | stopped; listener printed        |
| 7    | Started, but a smoke check failed                          | running new code, **degraded**   |
| 8    | Unit failed to start or went to `failed`                   | down; last 50 journal lines filtered for errors (section 7) |

## 4. Database backup

- **Where:** `~/backups/rakazo/` (mode 0700). This is outside the checkout, so `git status` and
  `git clean` never touch it. The existing `<repo>/backups/` from `backup.sh` is left alone.
- **How:** run `pg_dump -Fc` inside the Compose Postgres container, so the credentials stay in the
  container's environment and are never on a command line or in output:
  `docker compose … exec -T postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$tmp"`.
  This is the same pattern as `scripts/backup.sh`, but in custom format. Write to
  `.rakazo-<stamp>.dump.partial` with umask 077, and rename only after the checks below pass.
- **Name:** `rakazo-<UTC yyyymmddTHHMMSSZ>-<OLD short sha>.dump`. The sha says which code the dump
  matches, which the rollback needs.
- **Check:** `pg_dump` exits 0, the file is not empty (`-s`), and
  `pg_restore --list < dump` (run in the container through `exec -T`) succeeds and lists the
  `_prisma_migrations` table data. The summary prints the size and the TOC entry count. If any of
  these fail → exit 4, and the partial file is deleted.
- **Keep N:** the newest `RAKAZO_UPDATE_KEEP_BACKUPS` dumps (default 10). Older ones matching the
  exact pattern `rakazo-*.dump` in that directory are deleted. Pruning runs only after the new dump
  has passed its checks, and never deletes the dump just written. Nothing else in the directory is
  touched.
- **What it does not cover:** `data/` (bot homes, attachments). A code rollback does not change
  `data/`. Migrations do not touch it either: they change the database only. Dumps stay small and
  fast. `scripts/backup.sh` (with `RAKAZO_BACKUP_SKIP_HOMES=0`) remains the full backup, for Nat to
  run separately.

## 5. Prerequisites before the first run (Nat, read-only checks plus one change)

- **P1, remote (D1).** `CLAUDE.md` says the VM checkout still tracks upstream `elie222/rakazo` `main`.
  While that is true, `git pull origin main` pulls upstream, not the fork, and the script cannot
  even reach the VM, because it exists only in the fork. Before the first run, the VM's `origin`
  must point at `Nat-D/rakazo`. The fork's `main` must also be a fast forward of the VM's current
  `HEAD`; check this with `git fetch <fork> main && git merge-base --is-ancestor HEAD FETCH_HEAD`.
  If it is not, Nat decides how to move across once. This is a deploy.
- **P2, unit facts.** Read `systemctl --user cat rakazo.service` to find: the Compose files and
  project the unit uses for Postgres (probably `docker-compose.yml` plus
  `docker-compose.postgres-host.yml`), whether `ExecStop` stops Postgres, and `KillMode` and
  `TimeoutStopSec`. Also check whether `.env` sets `RAKAZO_DEV_TAILNET`, `WEB_PORT` or `API_PORT`.
  Check only whether each is set (`grep -c '^NAME=' .env`); never print values. The answers go into
  a non-secret config file, `~/.config/rakazo-update.conf` (compose files, expected origin URL,
  ports, keep count). The script reads that file and has defaults for every setting.
- **P3, journal.** Run `journalctl --user -u rakazo.service -n 5` as ubuntu and confirm it shows the
  unit's output. The journal scan depends on it. If user journals are not persisted, the scan
  falls back to `journalctl _SYSTEMD_USER_UNIT=rakazo.service`.

## 6. Post-restart smoke test

The smoke test runs in this order and stops at the first failing group. Each check has its own
timeout. The overall deadline is `RAKAZO_UPDATE_SMOKE_TIMEOUT` (default 300 s), because the
start-up migrate, tsx and Vite's dependency optimisation all happen inside it.

1. **Unit active:** `systemctl --user is-active rakazo.service` returns `active`. Poll every 2 s. If
   it returns `failed`, exit 8 immediately.
2. **API:** `curl -fsS --max-time 5 http://127.0.0.1:3100/health` returns 200. Retry every 3 s
   until the deadline: the migration runs before the api listens. Then `/ready` must return 200,
   which confirms the database is reachable.
3. **Supervisor:** `http://127.0.0.1:7091/health` returns 200.
4. **Worker:** `/tmp/rakazo-worker-health.json` exists and has a heartbeat newer than `T0`. The
   script checks this with `node -e` reading the JSON. It does not run `health-check.ts`, because
   that needs the build.
5. **Ports are where Tailscale Serve expects them:** for each of 5173, 3100 and 7091,
   `ss -ltnpH "sport = :$p"` gives a PID whose `/proc/<pid>/cgroup` contains `rakazo.service`.
   This catches the silent move to 5183 (section 1).
6. **Web root:** `GET http://127.0.0.1:5173/` returns 200 and the body contains
   `<script type="module"`.
7. **Module graph** (`smoke-dev.mjs`): start at `/`, collect `<script type="module" src>` entries
   (today that is `/src/main.tsx`), and fetch each through the dev server. Each JS response is
   parsed for static imports, re-exports and `import("…")` specifiers. Every same-origin path
   (`/src/…`, `/@fs/…`, `/@id/…`, `/node_modules/.vite/deps/…`) is queued, breadth first, with
   concurrency 8. A guard stops the crawl at 5000 modules. The check fails if any response:
   - is not 2xx, or
   - contains `Failed to resolve import`, `Pre-transform error` or `does the file exist?`.

   A 504 `Outdated Optimize Dep` response means Vite re-optimised its dependencies during the
   crawl. Such a response is retried up to 3 times after 2 s. The crawl then restarts from `/`
   once, because the dependency hashes change.

   Fixed canaries are always fetched as well, even if the crawl did not reach them. The list
   starts with `/@fs/home/ubuntu/rakazo/packages/chat-ui/src/markdown-math.web.tsx` and is kept
   in `smoke-dev.mjs`. Output is one line per failing URL, with the first 200 characters of the
   error. Module bodies are never printed.

   The crawl also warms Vite's transform and dependency caches, so the phone's first load after
   the update is not the cold one.
8. **Journal scan:** `journalctl --user -u rakazo.service --after-cursor=<T0 cursor> -o cat`,
   filtered with
   `grep -E 'Failed to resolve import|Pre-transform error|Internal server error|ERR_MODULE_NOT_FOUND|Cannot find module'`.
   It runs after the crawl, because Vite only logs resolve errors for modules it was asked to
   transform. The script prints the match count and at most 5 matching lines, each cut to 200
   characters. It never prints the whole journal (section 7).
9. **Migration status**, from the same journal slice:
   - `Holding back until the next migration run: …` → reported as "deferred: <names>".
   - Prisma's applied or "No pending migrations" lines → reported as applied.

   The script also compares the count of rows in `_prisma_migrations` (via `compose exec … psql
   -tAc`, which outputs the count only) before step 5 and after the smoke test. If the start-up
   migrate failed, `dev.mjs` exits and the unit fails, so that case already shows up as exit 8.
10. **Optional and non-fatal: tailnet reachability.** Read the HTTPS host from
    `tailscale serve status --json` (read-only), then `curl -fsS --max-time 10` that host's port
    5173 root. The result is shown as ✓, or as ⚠ with no change to the exit code. The script never
    runs `tailscale serve` or `tailscale funnel` with arguments that change config.

If step 7 or 8 fails, the script retries once (section 8): stop the unit, delete Vite's dependency
cache, start the unit again, and re-run steps 1–8. If they fail again → exit 7.

### Migration decision: rely on the start-up migrate, do not add a separate one

`dev.mjs` already runs `pnpm db:migrate` on every start, under the advisory lock, before any service
starts. It is also the only place the VM has ever migrated. If the script ran `pnpm db:migrate`
itself and then restarted the unit, **one update would run two migrate passes**:

- The first pass would record each new `-- deferred` migration as seen and hold it back.
- The second pass, inside the restart, would apply it.

That defeats the deferral, which is meant to keep the previous release (`OLD`) working against
the database so that rolling back one release is safe. With a single start-up pass per update, a
deferred migration lands at the next update. That is the intended "one release later".

Consequences, recorded in the summary and in the README:

- **This affects the first real run of the script.** The deferred migration held at the 15:32Z
  restart today is already in `_deferred_migrations`. Any restart applies it, including the first
  run of this script. The pre-run backup covers it, and the summary names it (step 2 lists
  "already-seen deferred migrations").
- **Any restart counts as a migration run.** That includes a VM reboot or a manual restart, so a
  deferred migration can land earlier than "next update". This is unchanged from today, and the
  README states it.
- `RAKAZO_DEPLOYED_MIGRATIONS` would tie the deferral to releases rather than to runs. Using it
  means `dev.mjs` or the unit has to pass it on. That change is out of scope here (section 9).

*Rejected:* migrating explicitly before the restart and accepting double passes (it breaks the
deferral contract). Also rejected: migrating explicitly and making `dev.mjs` skip its own migrate
(that changes an upstream file, against section 9).

## 7. Secrets and output hygiene

- The script never `cat`s, `source`s or echoes `.env`. Compose reads `.env` through `--env-file`,
  and `pg_dump`/`psql` read credentials from the container's environment through `sh -c '… "$VAR"'`
  with single quotes. Use `set -euo pipefail` and never `set -x`.
- Only the script's own messages go to stdout. Output from `pnpm install` and `db:generate` goes to
  the run log (0600) and is shown only when that step fails (last 40 lines). That output contains
  no `.env` values, because neither command prints environment.
- Journal output is only ever shown filtered by the error patterns, and cut short. An app log line
  could contain a token, so dumping the raw journal is not allowed.
- Exit 8 prints the last 50 journal lines **filtered** for `error|Error|failed`, each cut to 200
  characters. The full journal is left for Nat to read.
- Tests (section 10) seed a fake `.env` with a sentinel value and assert that it never appears in
  stdout, stderr or the run log.

## 8. Vite dependency cache: clear it on every update?

**No, not by default.** Clear it once automatically if the smoke test fails, and offer
`--clear-vite-cache` for manual runs.

Reasoning:

- The incident was not a dependency-cache problem. `@rakazo/logging/best-effort` is a workspace
  package source import. Vite resolves and transforms workspace sources on request and never
  pre-bundles them into `node_modules/.vite/deps`. The stale state lived in the long-running
  process's resolver and module graph, and a restart fixes that. The restart is always done.
- Vite already invalidates the pre-bundle cache on its own. The cache hash covers the lockfile, the
  Vite config and the relevant `optimizeDeps` options. Any dependency change comes with a lockfile
  change, which `pnpm install --frozen-lockfile` enforces, and that change causes a re-optimise on
  start.
- Clearing it every time has a cost: a cold optimise on the first page load after each update,
  which is slower on the phone. It also makes Vite more likely to re-optimise during the crawl and
  force a reload. It would also hide the case where the restart alone did not help, which is useful
  to know.
- It does help in rare cases: a hand-edited `node_modules`, a crash during an optimise, or a pnpm
  store that changed without a lockfile change. So the script uses it as a **single automatic
  retry** when the module-graph check or journal check fails. It deletes `apps/web/node_modules/.vite`
  and the root `node_modules/.vite` if present, and nothing else. The summary says the retry
  happened, so a recurring need for it gets noticed.

## 9. Fork-only, small and isolated

- All new files live in `scripts/self-host/` (a new directory that upstream does not have) and in
  this plan. No upstream files change: not `scripts/dev.mjs`, not `scripts/backup.sh` or
  `scripts/restore.sh`, not the Vite config, not any `package.json` (no new root script), not
  `docs/self-host*.md`. Upstream merges into the fork therefore cannot conflict with this work.
- The script depends on these upstream behaviours: `pnpm dev`'s start-up migrate, the
  `-- deferred` marker text, the `/health` routes, the worker heartbeat path, `DEFAULT_PORTS`, and
  the `index.html` module entry. The tests (section 10) pin each of them to the current code, so an
  upstream change breaks a fork test in the merge PR instead of breaking the VM after it.
- Nothing is proposed upstream.
- No timer, cron job or git hook is added. The script is still run by a person or a bot after a hub
  merge (D3). It only makes that run uniform and checked.

## 10. Testing

All tests run in CI or the hub lane except T5–T7, which need an LXD VM or Nat.

- **T1, script logic** (`scripts/self-host/update-vm.test.mjs`, run with `node --test`): run
  `update-vm.sh` against a temporary git repo, with `RAKAZO_UPDATE_ROOT` and a `PATH` of shims for
  `git` (a real git on a temp bare remote), `pnpm`, `systemctl`, `docker`, `journalctl`, `ss`,
  `curl` and `flock`. The shims record their calls and return scripted results. Assert:
  - The call order matches section 3.1 exactly, and `systemctl --user restart` happens on every
    path except exits 2 and 6.
  - Dirty tracked file → exit 2 and no other command runs. An untracked `.env.bak-x` → the run
    proceeds, and the file is still present and unchanged afterwards (hash compared).
  - Not a fast forward → exit 3 before `stop`.
  - An empty dump, `pg_dump` failing, or `pg_restore --list` failing → exit 4, no partial file
    left, and the unit restarted on `OLD`.
  - `pnpm install` failing → exit 5, `HEAD == OLD`, and install, generate, restart and smoke run
    again.
  - Each smoke failure → exit 7. One Vite cache clear plus restart happens, and only for graph or
    journal failures.
  - Retention keeps exactly N dumps, deletes only matching names, and never deletes the new dump.
  - A second concurrent run → exit 2 (lock).
  - A sentinel secret in the fake `.env` never appears in any output or the run log.
- **T2, smoke-dev.mjs** (same `node --test` file): a tiny Node HTTP fixture server serves an
  `index.html` plus modules. Cases:
  - a clean graph passes;
  - a module returning 500 with `Failed to resolve import "@rakazo/logging/best-effort"` fails and
    names the URL;
  - a 504 `Outdated Optimize Dep` that clears on retry passes;
  - a dynamic `import("/src/x.tsx")` target is crawled;
  - the 5000-module guard trips cleanly;
  - per-request and total timeouts are honoured.
- **T3, contract pins** (same file): read the repo and assert the facts the script depends on:
  - `DEFAULT_PORTS` in `scripts/dev.mjs` is `{ web: 5173, api: 3100, supervisor: 7091 }`;
  - `dev.mjs` contains `runPnpm(["db:migrate"]`;
  - `DEFERRED_MIGRATION_MARKER === "-- deferred"`;
  - `apps/api/src/http/health.ts` defines `/health` and `/ready`;
  - `WORKER_HEALTH_FILE` is `/tmp/rakazo-worker-health.json`;
  - the supervisor routes include `/health`;
  - `apps/web/index.html` has a `type="module"` entry;
  - the canary file exists.
- **T4, real dev server** (hub or test lane, no Docker): `pnpm install`, then start only
  `pnpm --filter @rakazo/web dev` and run `smoke-dev.mjs` against it. It must pass. Then add an
  import of a nonexistent workspace subpath to a chat-ui file in the scratch checkout and run it
  again. It must fail with `Failed to resolve import`. This reproduces the incident's failure mode,
  so the check is known to catch it.
- **T5, rehearsal on a scratch LXD VM or container** (test lane, after review; never on the live
  VM): a clone of the fork at `1845de9~1` with the same `--user` unit shape and Compose Postgres
  (with the host overlay). Run:
  1. `update-vm.sh` to `1845de9`, then to the head of the PR. Expect exit 0, a summary showing the
     held-back deferred migration, and a dump present.
  2. `rollback-vm.sh` (code only). Expect exit 0 and the smoke test green on `OLD`. This also
     answers the open question of how Prisma `migrate deploy` on `OLD` treats migrations applied
     by a newer checkout that are missing from its folder; record the observed behaviour in the
     README.
  3. `rollback-vm.sh --restore-db`. Expect `_prisma_migrations` back to its pre-update row count.
  4. A forced failure of each kind from T1, on the real stack.
- **T6, first live run (Nat).** Nat runs `update-vm.sh` on the live VM during a quiet moment,
  reads the summary, and opens the app on the phone. This is the deploy. No session does it.
- **T7, rollback drill (Nat, optional).** Run `rollback-vm.sh` once right after T6, then
  `update-vm.sh` again. This confirms the documented path works on the real data.

## 11. Rollback (`scripts/self-host/rollback-vm.sh`, documented in the README)

Inputs: the `last-run` file (gives `OLD` and the dump path) or explicit
`--to <sha> --dump <path>`. Same lock, preflight and secret rules as the update.

**Code-only rollback** (default). Use it when the new code is broken but the database is fine. This
is usually true, because deferred migrations keep `OLD` compatible:

1. `systemctl --user stop rakazo.service`. Wait for the ports to be free.
2. `git switch --detach OLD`. The tree is clean (preflight). A detached `HEAD` makes the next
   `update-vm.sh` refuse until someone runs `git switch main`, so the bad commit is not pulled
   again without anyone noticing.
3. `pnpm install --frozen-lockfile`, then `pnpm db:generate`.
4. `systemctl --user restart rakazo.service`, then the full smoke test (section 6).

**Code plus database rollback** (`--restore-db`). Use it when a migration damaged data or `OLD`
cannot run on the migrated schema. **Writes made since the update are lost**, so the script asks
for `--yes-lose-writes-since <stamp>`:

1. Stop the unit, as above.
2. Take a safety dump of the current database to `~/backups/rakazo/pre-rollback-<stamp>.dump`. It
   gets the same checks as section 4 and is never pruned automatically.
3. Inside the Postgres container, as `$POSTGRES_USER`, connected to the `postgres` database:
   - `DROP DATABASE "$POSTGRES_DB" WITH (FORCE)`, then `CREATE DATABASE "$POSTGRES_DB" OWNER "$POSTGRES_USER"`;
   - `pg_restore --exit-on-error --single-transaction -d "$POSTGRES_DB" < dump`, piped through
     `exec -T`.

   The `rakazo_app` role is server-wide, so it still exists. The start-up migrate re-provisions
   its login and grants, the same way `restore.sh` relies on the API's start.
4. Code-only steps 2–4.

If the restore fails, the database is left empty and the unit stopped. The script prints the
safety-dump path and the command to restore it, and exits non-zero. It never starts the app on an
empty database.

`scripts/restore.sh` is **not** used. It expects a plain SQL dump and an empty database, and its
final `compose up -d` would start the containerised api, worker and web on the same ports.

## 12. Option: serve a production build instead of `pnpm dev`

Measured in the hub container (24 cores, 30 GB RAM; the VM is smaller, so scale up):

| Step                                                         | Wall time | Peak RSS (node processes) |
| ------------------------------------------------------------ | --------- | ------------------------- |
| `pnpm --filter @rakazo/web build` (lingui extract + `vite build`) | 14 s  | about 2.0 GB              |
| `turbo build --filter=@rakazo/api --filter=@rakazo/worker` (with deps) | 29 s | about 1.4 GB       |
| `apps/web/dist` size                                          | 52 MB (with sourcemaps) |             |

Estimate for a VM with 2–4 vCPUs: **about 1–3 minutes of builds per update, at about 2–2.5 GB
peak**. The two builds run one after the other, not in parallel. If the VM has 4 GB of RAM or less,
the web build could hit OOM, so check `free -g` and `nproc` on the VM first (Nat).

At idle, a production stack (plain `node dist/index.js` × 3, plus a static web server) should use
noticeably less memory than four `tsx watch` and Vite processes. That is an estimate, not a
measurement, to be measured in T5.

What production mode changes:

- **Unit.** `ExecStart` would no longer run `pnpm dev`. It would run a small fork-only launcher
  (`scripts/self-host/start-prod.mjs`) that does what `dev.mjs` does around the services:
  - read `.env`, run the migration once (`pnpm --filter @rakazo/api db:deploy`, the built CLI);
  - start `api` (`node dist/index.js`), `worker` (`node dist/index.js`), the supervisor (it has no
    build script, so it stays `tsx src/index.ts` via its `start`), and the web server.

  The unit file changes, and that change is Nat's to make.
- **Web server and port.** Use the built `standalone-server.ts` path (`dist-server/index.js`,
  produced by the server bundle build), or `vite preview`.
  - `vite preview` binds **`0.0.0.0`** (`vite.config.ts`), which would expose 5173 on the VM's LXD
    bridge as well as loopback. It would need `--host 127.0.0.1`.
  - The standalone server already binds `127.0.0.1:5173`.
  - Either way it stays on **5173 on loopback**, so the Tailscale Serve mapping does not change.
    The Tailscale Serve and Funnel config must not change without Nat, and this plan changes neither.
  - If `.env` uses `RAKAZO_DEV_TAILNET=1` (P2), `dev.mjs` is what calls `tailscale serve` today. A
    production launcher must not take that over silently. Either Nat sets up Serve once by hand
    (persistent `--bg`), or the launcher keeps the same call. That choice is part of D2.
- **Environment.** `dev.mjs` derives `WEB_ORIGIN`, `BETTER_AUTH_URL`, `API_PROXY_TARGET`,
  `SANDBOX_SUPERVISOR_URL` and the tailnet host from its port block. The launcher has to set the
  same values, and `NODE_ENV=production` may change cookie and CSP behaviour. Both are checked in a
  rehearsal before Nat switches.
- **PWA and service worker.** Production builds register `/sw.js`, which caches assets under the
  build id. Today's dev mode never registers a service worker. Effects:
  - Good: the phone app starts faster and survives brief API restarts.
  - Risk: after an update, an open tab keeps the old build until the build-id handshake reloads
    it. The app already handles this (the `rakazo-build-id` asset and the asset archive in
    `server/asset-archive.ts` keep old hashed chunks for 7 days, but only when `asset-archive/`
    persists, so the launcher must keep it).
  - Rollback: switching back to dev mode leaves a registered service worker on the phone that keeps
    serving cached production assets. The fix is "clear site data" on the phone or an unregister
    page. This must be documented before switching.
- **Update script.** It gains a build step between generate and restart:
  `pnpm --filter @rakazo/web build` plus the api and worker builds. That adds 1–3 min of downtime
  if the service is stopped during the build. A failed build leaves the old `dist/` in place, and
  the script then auto-rolls back like an install failure (exit 5). Sections 3–8 stay the same,
  except that the module-graph crawl is replaced by fetching `index.html` plus every
  `/assets/*.js` it references (the build has already resolved every import, so a resolve error
  fails the build instead of reaching the phone).
- **Cost of not having HMR.** None on a live instance.

**Recommendation: yes, but as phase 2, not now.**

- **Phase 1 (this plan):** `update-vm.sh` in dev mode. Restart always, smoke-test the module graph,
  back up, and the rollback. Together these fix today's failure mode and the half-updated window,
  with no unit change beyond what Nat already runs.
- **Phase 2 (separate plan PR after phase 1 has run cleanly a few times):** `start-prod.mjs` plus a
  `--mode prod` branch in `update-vm.sh` (build before restart), rehearsed in T5's scratch VM. Nat
  then edits the unit's `ExecStart` and keeps 5173 loopback. That edit is a deploy.
- **Phase 3 (optional):** build the new release before stopping the service, into a second
  directory, so downtime is about one restart. Do it only if phase 2's downtime turns out to
  matter.

Why not now: phase 1 alone closes the incident class. Production mode needs a unit change and a
launcher that copies what `dev.mjs` does (migrate, environment, tailnet), and it adds service-worker
caching, which is harder to roll back from on a phone. Its build cost is affordable (minutes, about
2 GB) if the VM has the RAM, so it is not ruled out on cost. It is the right end state: a build
fails *before* restart on exactly the kind of error that reached Nat's phone today.

## 13. Risks and containment

| Risk | Containment |
| ---- | ----------- |
| Script deletes or changes untracked files (`.env`, `.env.bak-*`, `data/`) | It only uses `status --untracked-files=no`, `pull --ff-only` and `reset --keep` on a clean tree. No `clean`, `stash -u` or `checkout -- .`. T1 hashes an untracked file before and after. |
| A secret leaks into output or logs | No `set -x`. Credentials come from the container environment. The journal is only shown filtered and cut short. T1 has a sentinel test. |
| Service left stopped | `EXIT` trap restarts it (except exit 6, which says why). Covered in T1. |
| Ports move to 5183 and Serve points at nothing | Wait for free ports before start (exit 6), then the cgroup check on 5173/3100/7091 after. |
| Deferred migration applied too early | One migrate pass per update (section 6). The summary names held and pending deferred migrations. A backup is taken before every start. |
| Backup unusable | `pg_restore --list` check, non-empty, atomic rename. T5 restores one. |
| Disk fills with dumps | Keep N (default 10), plus the disk preflight. |
| Two bots update at once | `flock`. |
| Long downtime | About 1–2 min (stop → backup → pull → install → generate → start → smoke). This is acceptable for a single-user instance; phase 3 is there if not. |
| Upstream renames something the script relies on | T3 contract pins fail in the merge PR, not on the VM. |
| VM still tracks upstream | Preflight checks the origin URL (P1), exit 2. |

## 14. Out of scope

- Any change to how the VM is reached, to Tailscale Serve or Funnel, or any public ingress.
- Running the script on the live VM, editing the unit, or editing `.env`. All of these are Nat's.
- Automatic updates (timer, webhook, git hook). See D3.
- Changes to upstream files, including making `dev.mjs` honour `RAKAZO_DEPLOYED_MIGRATIONS` or
  pinning ports.
- Backing up `data/` on every update (`scripts/backup.sh` stays the full backup).
- Phase 2 and phase 3 implementation (section 12). Each gets its own plan PR.
- Changing approvals or anything a bot can approve as Nat.

## 15. Decisions for Nat

- **D1, which remote the VM tracks.** (a) Point `origin` on the VM at `Nat-D/rakazo`
  (recommended; the script then pulls the fork's reviewed `main`, which is where the script itself
  lives). (b) Keep `origin` as upstream and add a `fork` remote that the script uses. With (b),
  `dev.mjs` keeps comparing migrations against upstream `origin/main`, which can wrongly give the
  VM a branch database. That makes (b) worse. Either way, the first switch is a one-time deploy step
  by Nat (P1).
- **D2, dev server or production build.** (a) Stay on `pnpm dev` with phase 1 only. (b) Phase 1
  now, then phase 2 production mode (recommended, section 12), including who owns
  `tailscale serve` if `RAKAZO_DEV_TAILNET` is in use today. (c) Go to production mode right away.
- **D3, who may run `update-vm.sh`.** (a) Only Nat. (b) A bot, after a hub merge, once Nat says
  "update" for that merge (recommended; this keeps "a restart is a deploy" while making the run
  uniform). (c) A bot, automatically after every merge. That would be an unattended deploy, and
  this plan does not propose it.
- **D4, automatic rollback after a failed smoke test.** (a) No: exit 7, print the rollback
  commands, Nat decides (recommended; a code rollback after migrations ran is usually safe but not
  always, and a DB restore loses writes). (b) Automatic code-only rollback on exit 7. The automatic
  code rollback *before* any migration ran (exit 5) is always on and is not a decision.
