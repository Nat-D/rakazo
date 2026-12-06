# Plan: a repeatable, checked update for Nat's self-hosted Rakazo VM

Status: proposed (revision 4), waiting for review and for Nat's decisions (section 16).
Date: 2026-12-03.
Scope: fork only (`Nat-D/rakazo`). Nothing in this plan goes to upstream `elie222/rakazo`.
Nothing here is live until Nat deploys it. Writing and merging the script is not a deploy. Running
it on the VM is a deploy.

**Changes since revision 3 (`f3b0149`), after one failed and one passed plan review:**

- A code-only rollback now **forgets** the rolled-back run's not-yet-applied deferred migrations
  (deletes their `_deferred_migrations` rows, with the unit stopped), so the next update holds them
  back again and a second rollback stays safe. It refuses when one of them was already applied
  (sections 7.2 and 12). T1 and T5 run update → rollback → update → rollback.
- The worker is identified by `/proc/<pid>/cwd` = `<root>/apps/worker`, not its command line, which
  is the same for worker, api and supervisor (sections 5 and 9; T3 pins it).
- `WEB_PORT`, `API_PORT` and `SUPERVISOR_PORT` must be unset or the defaults; P2 and preflight
  refuse anything else, so the fixed ports in preflight and the smoke test are right (section 5).
- After an interrupted run (exit 9), the next run keeps the earlier `OLD` from the `deps-untrusted`
  marker instead of `HEAD`, so `last-run` and the rollback target stay right (section 3.1).
- A repair run refused for due deferred migrations names `--apply-deferred` when the app is down.
- Preflight wording for a detached `HEAD`; tracked files dirtied by `pnpm install`; P1/D1 now follow
  from the incident, which shows `origin` is very likely already the fork.
- Delivery: the module-graph crawler ships first, on its own (PR S); what is cut first if PR A
  grows, and what happens if T5 step 2 fails (section 15).

**Changes in revision 3 (from revision 2, `2bd416d`), after one failed and one passed plan review:**

- The code-only rollback no longer detaches `HEAD`. It moves `main` back to `OLD` with
  `git reset --keep` while the unit is stopped, and records the rolled-back commit so the next
  update does not pull it again silently. Nobody is ever told to `git switch` while the unit runs;
  a detached `HEAD` made by hand is reattached by the update itself, after the stop (sections 3.1
  and 12). T1 and T5 gain update → rollback → update cases.
- `NEW` is pinned to a commit SHA in step 2, and step 6 fast-forwards to exactly that SHA without
  fetching again (`git merge --ff-only "$NEW"`). T1 moves the remote between steps 2 and 6.
- Section 13 is rewritten against upstream's own production stack (`infra/compose/docker-compose.yml`,
  `docker-compose.prod.yml`, `docker-compose.images.yml`, `deploy-main.sh` and the self-host docs).
  Phase 2 now means the upstream Compose stack with images pulled from the fork's own CI, not a
  fork-only launcher. The cost estimate, recommendation and D2 follow from that.
- A failed install or generate inside the automatic exit-5 rollback is now exit 9 (down), and the
  `EXIT` trap never starts the unit while `node_modules` may not match the tree (section 3.1).
- The worker heartbeat file is machine-wide, so the worker check also requires a worker process in
  the unit's cgroup, and P2 confirms no other worker runs (section 9).
- "Every stop turns Serve off" is now a claim T5 checks, with the cases where it does not hold
  (section 6).
- Step 2's `DUE_DEFERRED` query is specified: which container, which role, a fresh database
  (section 3.1).
- The `/@fs` canary is derived from `RAKAZO_UPDATE_ROOT` (section 9).

**Changes in revision 2 (from revision 1, `af68083`), after two failed plan reviews:**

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
leaves the service running on every path but three named ones (exits 6, 8 and 9), and comes with a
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
    handler. **So a stop turns Serve off when `dev.mjs` reaches that handler, and every successful
    start turns it on again.** A start that fails during migrate never turns it on. Whether the
    handler runs under `systemctl stop` is not certain from the code: on SIGTERM, `dev.mjs` kills
    turbo and then re-sends the signal to itself, which its own handler catches, so the process
    ends only when its event loop empties. A SIGKILL (systemd's `TimeoutStopSec`, or step 3's
    unit-scoped kill) skips the handler and leaves Serve on. T5 step 4 records what actually
    happens (section 6).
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
- Upstream's production stacks: `infra/compose/docker-compose.yml` (built `migrate`, `api`,
  `worker`, `web`, `supervisor`), `docker-compose.prod.yml` (pullable app image, Caddy),
  `docker-compose.images.yml` (no checkout, pulled images) and `infra/compose/deploy-main.sh`, with
  `docs/self-host.md`, `docs/self-host-upgrading.md` and `docs/self-host-production.md`. Phase 1
  does not use them; section 13 compares them for phase 2.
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

That is eight new files, delivered over three implementation PRs (section 15).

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
   - `systemctl --user` works. When started through `lxc exec rakazo -- su -l ubuntu -c '...'` (not `sudo -u ubuntu -i`, section 11 T6), set
     `XDG_RUNTIME_DIR=/run/user/$(id -u)` if unset, then check `systemctl --user cat rakazo.service`.
   - **Unit shape matches the config** (`~/.config/rakazo-update.conf`, written from P2): the
     unit's `ExecStart*` lines and `EnvironmentFile=` names (not values) hash to the value
     recorded in P2. A changed unit is refused until P2 is redone.
   - **Backend gate** (section 5, P2): `env-probe.mjs` confirms the configured backend still
     holds. Any mismatch is refused.
   - **Serve and bind gate:** `RAKAZO_DEV_TAILNET` and `RAKAZO_DEV_HOST` are in the state P2
     recorded (set or not; `RAKAZO_DEV_HOST`, when set, must be a loopback address).
     `WEB_PORT`, `API_PORT` and `SUPERVISOR_PORT` are each unset or equal to the default
     (5173, 3100, 7091), compared by `env-probe.mjs` without printing them. Any other value is
     refused (P2). That is why the fixed ports below and in section 9 are correct.
   - `HEAD` is on `main` (`git symbolic-ref --short HEAD`), or detached at a commit that `main` is
     an ancestor of (`git merge-base --is-ancestor main HEAD`); anything else is exit 2. And
     `git remote get-url origin` equals the configured URL (P1). Neither script ever detaches
     `HEAD`. If someone detached it by hand, the run goes ahead with `OLD` = the detached commit,
     nothing in the tree moves before the stop, and step 6 reattaches `main` while the unit is
     stopped; step 2's `HEAD`-ancestor check then also covers `main`. No message, README
     line or hint ever tells anyone to run `git switch` or `git checkout` while the unit runs: under
     `tsx watch` and Vite HMR that is the half-updated stack from section 1.
   - **Rolled-back commit:** if `~/.local/state/rakazo-update/rolled-back` exists (written by
     `rollback-vm.sh`, section 12), its commit and time are printed. Step 2 acts on it.
   - **Untrusted `node_modules`:** if the `deps-untrusted` marker exists (written by exit 9, below),
     it is printed. The run goes ahead (installing is exactly the repair), but the unit is not
     started by the trap until this run's own install and generate succeed. The marker records
     the `OLD` of the run that set it (for `rollback-vm.sh`, its target), the last commit the
     database was prepared for. While the marker exists, **that** commit is this run's `OLD`, not
     `HEAD`: it goes into `last-run`, `NEW_DEFERRED` is computed from it, the exit-5 path resets to
     it, and a tree left on the interrupted run's `NEW` is not mistaken for a repair run. So
     `rollback-vm.sh`'s default target stays the commit that last ran.
   - **No tracked changes:** `git status --porcelain --untracked-files=no` is empty. Untracked
     files (`.env`, `.env.bak-*`, `data/`, `backups/`) are never read, listed or changed. No
     `git clean`, `git stash -u` or `git checkout -- .`.
   - **Ports are ours:** every listener on 5173, 3100 and 7091 (`ss -ltnpH`; the defaults, which
     the port gate above guarantees) belongs to a PID whose
     `/proc/<pid>/cgroup` contains `rakazo.service`, or there is none. A foreign holder (another
     checkout's `pnpm dev`, a hand-started Vite) is refused *now*, while the service is still up,
     instead of being found after the stop.
   - Disk: warn below 5 GiB free, fail below 2 GiB.
1. **Record** `OLD=$(git rev-parse HEAD)` (or the marker's commit, above) in the run log
   (`~/.local/state/rakazo-update/<UTC stamp>.log`, mode 0600) and in `last-run`.
2. **Fetch, pin and pre-check** without touching the tree. This is the only fetch in the run:
   `git fetch origin main`, then **pin** `NEW=$(git rev-parse --verify 'origin/main^{commit}')`, a
   full SHA, written to the run log and `last-run`. Everything after this uses that SHA, never
   `origin/main`, so a merge that lands during the run cannot change what was analysed, backed up
   for and installed. Then `git merge-base --is-ancestor HEAD "$NEW"` (fails → exit 3, nothing
   stopped); with a detached `HEAD`, preflight already proved `main` is an ancestor of `HEAD`.
   - **Rolled-back commit:** if `rolled-back` names `NEW` itself, exit 2 unless
     `--allow-rolled-back` is given: `origin/main` has not moved since that commit was rolled back,
     so updating would install the same broken code. When `NEW` is a later commit (a fix was
     merged), the run goes ahead and the summary says that `NEW` contains the rolled-back commit.
     A successful update deletes `rolled-back`.
   - **Deferral picture** (section 7.1):
     - `NEW_DEFERRED`: migration folders new in `OLD..NEW` whose `migration.sql` starts with
       `-- deferred` (read with `git show "$NEW":…`). The start will hold these back.
     - `DUE_DEFERRED`: deferred migrations in `NEW`'s folder whose names are in
       `_deferred_migrations` but not applied in `_prisma_migrations`. The start will apply these.
   - **How `DUE_DEFERRED` is read** (the unit is still running, so this is a read-only query
     against the live database): through the backend P2 recorded, inside the Postgres container,
     never from the host with a URL. For `compose`, `docker compose --env-file .env -p <project>
     -f <files> exec -T postgres sh -c 'exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U
     "$POSTGRES_USER" -d "$1" -f -' sh "$DBNAME"`, with the database name from `env-probe.mjs`'s
     0600 temp file (section 4.2). The role is the container's `POSTGRES_USER`, the owner of the
     database and of both tables, read from the container's own environment and never printed. For
     `managed`, `docker exec -i rakazo-dev-postgres psql … -U rakazo -d rakazo` (fixed development
     credentials). The SQL comes on stdin and is one transaction with
     `SET TRANSACTION READ ONLY`. It first checks `to_regclass('_deferred_migrations')` and
     `to_regclass('_prisma_migrations')`, the same way `deferred-migrations.ts` does: if
     `_deferred_migrations` does not exist (no deferred migration was ever seen, or a fresh
     database), `DUE_DEFERRED` is empty; if `_prisma_migrations` does not exist either (an empty
     database), the summary says "fresh database: every migration applies at the start". Otherwise
     it selects `name` from `_deferred_migrations` where no row in `_prisma_migrations` has that
     `migration_name` with `finished_at IS NOT NULL AND rolled_back_at IS NULL`, and the script
     keeps the names that are also folders in `NEW`. Only migration names reach the output. A
     failing query (container down, SQL error) is exit 2: without the deferral picture the run
     cannot keep the rules in section 7.
   - If `OLD == NEW` (a repair run) and `DUE_DEFERRED` is not empty, exit 2 unless
     `--apply-deferred` is given: a repair restart right after an update would apply that
     update's deferred migration and end the window in which a code-only rollback is safe. When
     the app is down (`down-since` exists or the unit is not active, for example after exit 8),
     the refusal says so and names both ways out: `update-vm.sh --apply-deferred` to start on the
     current code and apply `<names>`, or `rollback-vm.sh` to go back. The README's "Rakazo is
     down" section says the same.
3. **Stop:** `systemctl --user stop rakazo.service`. Wait up to 30 s for 5173, 3100 and 7091 to be
   free. If a port is still held by a process in the unit's own cgroup, run
   `systemctl --user kill --signal=SIGKILL rakazo.service` (scoped to that unit, nothing else) and
   wait 10 s more. With `KillMode=mixed` that command exits non-zero (`Failed to send signal
   SIGKILL to auxiliary processes: Invalid argument`) while the unit's processes still die (T5), so
   its exit status is logged and the ports decide. If anything still holds a port, print pid and
   command name, exit 6 (section 3.3). With `RAKAZO_DEV_TAILNET=1`, a plain stop has turned Serve
   off (section 6). Serve is read before this step; when the unit is not active then, the smoke
   test expects the Serve state the unit sets instead of that reading (section 6).
4. **Postgres is up** (section 4): check that the backend P2 recorded is running and is the same
   instance as before the stop. Never start a second Postgres.
5. **Back up** (section 4). Exit 4 if it fails.
6. **Update to the pinned commit, without fetching:** mark `node_modules` as not matching the
   tree (below), then, if `HEAD` is detached, `git switch main`; then `git merge --ff-only "$NEW"`.
   Check `git rev-parse HEAD` equals `NEW`. No `git pull`, so nothing fetched after step 2 can
   arrive. On failure (exit 3), if `HEAD` is still `OLD`'s commit and the tree is clean, the mark is
   cleared and the trap starts the unit on `OLD`; otherwise the tree is reset with
   `git reset --keep OLD` first, and if that fails too, the run is treated like exit 9.
7. **Install:** `pnpm install --frozen-lockfile`.
8. **Generate:** `pnpm db:generate`, every time (the `dev.mjs` mtime check can be defeated by a
   pull). After both succeed, the mark is cleared: `node_modules` and the Prisma client now match
   `NEW`. Then `git status --porcelain --untracked-files=no` is checked again. If install or
   generate changed a tracked file despite `--frozen-lockfile` (a lifecycle script or generator
   writing into the tree), those files are restored with `git restore --source=HEAD --staged
   --worktree -- <paths>`: preflight proved the tree clean and the unit is stopped, so only this
   run's commands changed them, and the tree must equal the reviewed `NEW`. The path names go in
   the run log and the summary (`⚠ install changed tracked files: <paths> (restored)`); the smoke
   test then decides the exit code. Without this, the next run's preflight would refuse forever
   and invite a hand fix while the unit runs. The same check runs after every install in the
   exit-5 path and in `rollback-vm.sh`.
9. **Prepare the single start:** if `NEW_DEFERRED` is not empty, or `--clear-vite-cache` was
   given, delete the Vite dependency cache now (section 8), because there will be no retry.
10. **Start once:** check again that 5173, 3100 and 7091 are free: step 3's check was before the
    backup and install, and a process that bound a port since then makes `dev.mjs` silently move
    all three ports one block up (T5 saw 5183, 3110 and 7101, with Serve pointed at 5183). A held
    port is exit 6, not started. Then load a runtime drop-in,
    `$XDG_RUNTIME_DIR/systemd/user/rakazo.service.d/zz-rakazo-update-no-restart.conf` with
    `Restart=no`, and `systemctl --user daemon-reload` (section 7.1: the unit's own
    `Restart=on-failure` would follow a crash with a second start on `NEW`). The unit file is not
    changed; the drop-in is removed, with another reload, when the script exits. Record
    `T0_CURSOR` (`journalctl --user --show-cursor -n0`) and `T0_MS` (`date +%s%3N`), then
    `systemctl --user restart rakazo.service` and read `NRestarts`. The unit is stopped, so this
    starts it; `dev.mjs` migrates and starts the services. The exit-5 path, the cache retry,
    `rollback-vm.sh` and the trap's start go through the same function.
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
    rollback   scripts/self-host/rollback-vm.sh   (code only; forgets "held back" above so the next
               update holds it again; refused once it has been applied)
               database restore: see README (ask Nat)
    ```

**Failure after step 6 and before step 10** (install or generate fails): the tree is on `NEW`, no
start has happened since the stop, and the database is as the backup left it. The script rolls the
code back automatically: `git reset --keep OLD` (safe, the tree is clean), `pnpm install
--frozen-lockfile`, `pnpm db:generate`, one start, smoke. It exits 5 if `OLD` passes the smoke
test, 7 if `OLD` starts but fails it, 8 if the unit fails. The local `main` is back at `OLD`, and the
next run fetches and pins again.

**The automatic rollback's own install or generate fails** (for example the network went away
during step 7 and is still away): the tree is on `OLD`, but `node_modules` and the Prisma client
are partly `NEW`'s, partly `OLD`'s, or missing. Starting now would run `OLD` on `NEW`'s
dependencies, the problem section 1 exists to remove, so **the script does not start the unit**.
It retries the failed command once after 30 s. If that fails too, it keeps the `deps-untrusted`
marker, writes `down-since`, prints the last 40 lines of the failed command, and exits **9**
(down). The last line is `RAKAZO IS DOWN: dependencies do not match the code; run
scripts/self-host/update-vm.sh when the network is back`. That next run is an ordinary update from
the marker's `OLD` to the newly pinned `NEW` (preflight, above): it stops nothing (the unit is already stopped), backs up, installs
and generates, and only then starts once. The README tells people not to `systemctl --user start`
the unit by hand while the marker exists, and why.

**Failure in step 10 or 11** (the unit started, so a migration ran): **no automatic code or
database rollback.** The script exits 7 or 8 and prints the rollback commands. Nat decides
(section 12).

**Any exit** goes through an `EXIT` trap: if the script stopped the unit and has not started it
again, the trap starts it (on `OLD`, since the tree has not moved or was reset). That start is a
migration run (section 7.2). The trap **only starts the unit when `node_modules` match the tree**:
the script sets the `deps-untrusted` marker immediately before it moves the tree (step 6, the
exit-5 reset) and clears it only after install and generate for the new tree have both succeeded.
A marker that is still set (a failed install, or the script killed in the middle of one) means no
start and exit 9. The exceptions, where the trap does not start the unit:

- exit 6: starting would move the ports;
- exit 9: `node_modules` may not match the tree;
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

This table lists every code the two scripts can return; `update-vm.sh` and `rollback-vm.sh` share
it. `OLD == NEW` (nothing newer on `origin/main`) is not a code of its own: it is a repair run
(exit 0, or exit 2 when a held deferred migration would be applied), and a `NEW` that does not
descend from the checkout is exit 3.

One rule decides between the "down" and "degraded" codes: **6, 8, 9, 10 and 11 mean the unit is
not running; 7 means it is running but a check failed**, whichever step got there.

| Code | Meaning                                                    | Service state after exit         |
| ---- | ---------------------------------------------------------- | -------------------------------- |
| 0    | Updated (or repair run), started once (twice if the retry ran), smoke passed | running new code |
| 2    | A usage error, or preflight refused: tracked changes, branch, remote, lock, disk, systemd, unit shape, backend, Serve/bind/port settings, foreign port holder, a failed `DUE_DEFERRED` query, `NEW` is the rolled-back commit, or a repair run with due deferred migrations; for `rollback-vm.sh`, a held-back migration of the rolled-back run is already applied | untouched |
| 3    | Not a fast forward (step 2), or the fast-forward to the pinned `NEW` failed (step 6) | running old code (untouched, or restarted by the trap) |
| 4    | Backup failed or was invalid                               | running old code (restarted by the trap) |
| 5    | Install or generate failed; rolled back to `OLD`, and `OLD` passed the smoke test | running old code |
| 6    | A port is still held after the stop and the unit-scoped kill; or one was taken after that check and before the start (not started); or `dev.mjs` moved off the default ports after the start (the unit is stopped at once) | **down**; holder printed (below) |
| 7    | The unit is active, but a smoke check failed (on `NEW`, after the retry if one was allowed; or on `OLD` after exit-5 handling) | running, **degraded** |
| 8    | The unit failed to start, or went to `failed` or `inactive` during the smoke test, or systemd restarted it after the script's start (`NRestarts` grew or `auto-restart`; the unit is stopped at once, section 7.1) | **down**; filtered journal lines (section 10) |
| 9    | `node_modules` may not match the tree: the exit-5 rollback's install or generate on `OLD` failed (after one retry), or the script was interrupted between moving the tree and a successful install and generate. Not started on purpose | **down**; tree on `OLD` (or on `NEW` if interrupted; the output says which); `deps-untrusted` marker set |
| 10   | The run stopped the unit and failed before its dump (exit 4's causes), while a held deferred migration in the tree is due: the trap's start would apply it with no dump from this run. Not started on purpose | **down**; fix the backup, then run `update-vm.sh` again (it dumps before it starts) |
| 11   | `rollback-vm.sh --restore-db`: a rename failed halfway and renaming back failed too, so no database has the live name. Not started on purpose | **down**; both database names printed; Nat decides |
| 130, 143 | Interrupted by SIGINT or SIGTERM (`finish` still runs). Between the stop and the start it becomes 9 or 10 under those exits' conditions | between the stop and the start: as exit 4 (the trap restarts the unit; **down** if it was down before the run); after the start: as the start left it |
| other (e.g. 1) | A command failed unexpectedly under `set -e`; `finish` runs as for any exit, with the failing command's code, and the run log has its output. Not a planned outcome: report it as a bug | as for 130/143 |

**Exits 6, 8, 9, 10 and 11 leave the app down until a person acts.** There is no pager on this
instance, so the alert is the run itself: the script is only ever run by Nat or by a bot Nat asked
to run it (section 16), and the person or bot running it must relay a non-zero exit to Nat at once.
The last line printed for 6, 8, 9, 10 and 11 starts with `RAKAZO IS DOWN:` and names the next
command, so a bot can pass it on unchanged. The script also writes `down-since` in
`~/.local/state/rakazo-update/`, and the next run of either script prints it first. With
`RAKAZO_DEV_TAILNET=1`, Serve is off in these cases when a plain stop ended the unit, and stays on
when the unit-scoped SIGKILL did (section 6, as T5 step 4 observed).

For exit 6 specifically: the script kills only processes in `rakazo.service`'s own cgroup, through
`systemctl --user kill`, which cannot reach anything else. A holder outside the unit is never
killed: it could be another checkout or a person's session. Because preflight already refused
foreign holders while the service was up, exit 6 means something bound a port during the stop
window, or later during the backup or install. Step 10 checks again right before the start; and
if a port is taken between that check and `dev.mjs`'s `choosePorts()`, the smoke test notices the
move (`dev.mjs`'s `[dev] Open …:<port>` journal line names another web port, or the unit listens
one `PORT_STEP` block up while a default port has no listener of its own), stops the unit at once
and exits 6 instead of waiting out the 300 s deadline. The printed next step is: stop that
process, then `systemctl --user start rakazo.service`; after a move the start has already run the
migrations, and the line names anything it held back, which the next start applies.

### 3.4 The scripts never run from the checkout they change

`git merge --ff-only` (step 6) and `git reset --keep OLD` (exit-5 handling, rollback) rewrite files in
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

- **P1, remote.** The hub instructions say the VM checkout tracks upstream `elie222/rakazo` `main`.
  The incident says otherwise: `git pull --ff-only origin main` fetched `1845de9`, "Merge upstream
  elie222/rakazo main … into the fork (#7)", the fork's own merge commit, so `origin` is very
  likely `Nat-D/rakazo` already. P1 confirms it with `git remote -v` and records the URL. If
  `origin` is the fork, P1 is done and D1 does not arise. Only if it shows upstream does D1 apply:
  `origin` must then point at `Nat-D/rakazo`, with the fork's `main` a fast forward of the VM's
  `HEAD` (`git fetch <fork> main && git merge-base --is-ancestor HEAD FETCH_HEAD`), a one-time
  deploy by Nat.
- **P2, unit, backend and host facts.** Run `scripts/self-host/update-vm.sh --probe`. It changes
  nothing and prints only fixed tokens and names:
  - The unit: `ExecStart*`/`ExecStop*` command names, whether it runs Compose and with which files
    and project, `KillMode`, `TimeoutStopSec`, and `EnvironmentFile=` paths. The `Environment=`
    variable *names* only.
  - Backend tokens from `env-probe.mjs` (section 4.1), and which backend that implies. **If neither
    `compose` nor `managed` holds, stop here.** The update is not supported until Nat changes the
    setup.
  - Set or unset: `RAKAZO_DEV_TAILNET`, `RAKAZO_DEV_HOST` (and whether it is loopback),
    `RAKAZO_DEV_RUN_WITH`, `RAKAZO_DEPLOYED_MIGRATIONS`. For `WEB_PORT`, `API_PORT` and
    `SUPERVISOR_PORT`: `unset`, `default` or `other`. **`other` stops here**, like an unsupported
    backend: `dev.mjs` skips `choosePorts()` when `WEB_PORT` or `API_PORT` is set, and the
    supervisor reads `SUPERVISOR_PORT`, so the stack would listen where the script never looks.
    Supporting other ports is not worth a code path T5 would not exercise; Nat can unset them.
  - Serve: `tailscale serve status --json` reduced to the list of HTTPS ports and their
    `127.0.0.1:<port>` targets (no host names). Together with `RAKAZO_DEV_TAILNET`, this shows who
    owns Serve today (section 6).
  - Host size: `nproc`, `free -m` total and available, and swap. These are recorded, and D2 is
    decided on them (section 13).
  - Whether `ExecStop` stops Postgres.
  - Other workers: the number of `node` processes whose `/proc/<pid>/cwd` ends in `/apps/worker`
    (any checkout) outside `rakazo.service`'s cgroup, and the owner of
    `/tmp/rakazo-worker-health.json`. The command line cannot tell the worker apart: api, worker
    and supervisor all run `node …/scripts/dev-watch.mjs src/index.ts`, which spawns
    `tsx/cli watch src/index.ts`; only the working directory differs (section 9). Expected: 0 and `ubuntu`. A non-zero
    count is reported to Nat; the update still runs, with the heartbeat check marked weak
    (section 9).
- **P3, journal.** `journalctl --user -u rakazo.service -n 5` shows the unit's output. If user
  journals are not persisted, the script uses `journalctl _SYSTEMD_USER_UNIT=rakazo.service`; P3
  records which.
- **P4, rehearsal passed.** T5 (section 11) has passed on a scratch VM that matches the P2 answers:
  same backend and `RAKAZO_DEV_TAILNET` setting. The PR that records the T5 result is linked from
  the config file's comment. **No T6 before P4.**
  **Re-test, 2026-12-05, `main` at e8370d6** (scratch VM, since deleted; the full report is kept
  outside the repo): bugs A, B and C are fixed (PR #32). The install-twice variant of F9 was not
  reproduced; it is an accepted known gap, not a pass (section 11, T5).

## 6. Tailscale Serve

Facts, from `dev.mjs`, which apply to phase 1 as well as phase 2:

- **With `RAKAZO_DEV_TAILNET=1`:** `dev.mjs` owns Serve for the web port. A stop turns it off
  when `dev.mjs` reaches its `exit` handler (section 2); every successful start turns it on again
  after the migration. So the update (step 3 → step 10), the cache retry, the exit-3/4/5 restarts
  on `OLD`, and the rollback all toggle Serve. During downtime the phone then gets a Tailscale
  connection error, not a stale stack. **After exit 6, 8, 9, 10 or 11, Serve stays off** until the
  unit starts successfully, unless the unit-scoped kill ended it (below). Today's manual restarts
  already behave this way.
- **What T5 step 4 observed** on a scratch VM whose user unit matches the live one (no `ExecStop`,
  `KillMode=mixed`, `TimeoutStopSec=30`, `Restart=on-failure`, `RestartSec=10`, compose backend):
  a plain `systemctl --user stop rakazo.service` calls `tailscale serve --https=5173 off`, so Serve
  is off while the unit is down. The unit-scoped `systemctl --user kill --signal=SIGKILL
  rakazo.service` makes no `off` call, so Serve stays on and points at a closed port (a proxy
  error on the phone). With `KillMode=mixed` that kill also prints `Failed to send signal SIGKILL
  to auxiliary processes: Invalid argument` and exits non-zero while the unit's processes still
  die, so the scripts do not treat its exit status as a failure; the port check decides. The next
  start's `tailscale serve --bg` sets the same configuration again, so the comparison below still
  holds. The same applies to a SIGKILL from systemd's `TimeoutStopSec`.
- **Without it:** Serve was configured by hand (persistent `--bg`) and stays on. During downtime
  the phone gets a proxy error, and after exit 6, 8 or 9 it keeps getting one.

The script **never runs `tailscale serve` or `tailscale funnel` with arguments that change
configuration**. It does not take over, pin or disable `dev.mjs`'s toggling. It only reads
`tailscale serve status --json`, before step 3 and after the smoke test. The smoke test fails
(exit 7) if the set of HTTPS ports and their loopback targets differs from before the stop.

That comparison only makes sense when the unit was active before the stop. When it was not
(`down-since` after an earlier exit, or the unit stopped by hand), the reading before the stop is
Serve while down, without the web port, and every successful start would "differ" (T5 saw exit 7
on a healthy app, for `update-vm.sh` after exit 10 and for `rollback-vm.sh` after exit 7/8). Then,
with `RAKAZO_DEV_TAILNET=1`, the smoke test compares with what the unit sets instead: every other
HTTPS port and target as read, and the web port proxied to `http://127.0.0.1:5173` (its TCP entry
marking HTTPS allowed), nothing else on it. Without `RAKAZO_DEV_TAILNET`, Serve is hand-made and
not touched by a stop, so the reading is compared as it is. When the unit was active, the reading
is always compared as it is; the check is never skipped.
This plan proposes no change to Tailscale Serve or Funnel configuration in any phase. Whether
Serve should stay owned by `dev.mjs` or become a persistent, hand-made setting (so that a failed
start shows a proxy error rather than no service) is D3, Nat's decision, made and carried out by
Nat. Phase 1 works either way.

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
non-empty**. That includes systemd's own starts: with the unit's `Restart=on-failure`, a crash
after the script's start is followed by another start `RestartSec` later, and the unit loops in
`activating (auto-restart)` without reaching `failed` (T5 saw 29 restarts in 5 minutes, so a held
migration would be applied at the second). Step 10 therefore starts under a runtime `Restart=no`
drop-in, and the smoke test, at every wait, stops the unit and exits 8 if `NRestarts` grew since
the start or the sub-state is `auto-restart` (the fallback when the drop-in could not be loaded).
When it is empty, a second start on `NEW` is a no-op for migrations: nothing was held,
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
| `rollback-vm.sh` (code only) | `OLD` | Same as above. Before the start, with the unit stopped, it **forgets** the rolled-back run's not-yet-applied deferred migrations (section 12), so they are unseen again, as after a restore. If one was already applied, the code-only rollback is refused. |
| `rollback-vm.sh --restore-db` | `OLD` | The restored database predates `NEW`, so `NEW_DEFERRED` is unseen again. |
| Update after a code-only rollback | the newly pinned `NEW` | Holds the rolled-back update's deferred migrations back again (they are in `NEW_DEFERRED`, new in `OLD..NEW`, and unseen), so this update can be rolled back code-only too. If `NEW` is still the rolled-back commit, refused without `--allow-rolled-back` (step 2). |
| Exit 9 | none | No start: the unit stays down until the next update's install succeeds. |
| Repair run (`OLD == NEW`) | `NEW` | Applies `DUE_DEFERRED`; refused without `--apply-deferred` (step 2). |
| systemd restart-on-failure after the script's start | — | Prevented: the start runs under a runtime `Restart=no` drop-in until the script exits; a restart that happens anyway stops the unit, exit 8. |
| Manual restart, VM reboot, systemd restart-on-failure outside a run | current | Applies anything held. Unchanged from today and outside the script; the README says so. |

*Rejected:* holding the deferral across restarts with `RAKAZO_DEPLOYED_MIGRATIONS`. It would make
the hold depend on releases instead of runs, but it must reach `dev.mjs` through the unit's
environment (a drop-in or `EnvironmentFile` the script rewrites on each update). That is a unit
change, which is Nat's, and it moves deploy state into the unit. Phase 2 passes it to the
`migrate` container on each update, as upstream's `deploy-main.sh` does (section 13).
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
   `inactive` at any point during the smoke test → exit 8. At every wait in checks 1–7 and before
   the summary, two fast paths stop the unit at once: a restart by systemd (`NRestarts` above its
   value after the start, or sub-state `auto-restart`) → exit 8; `dev.mjs` off the default ports
   (its `[dev] Open …:<port>` line names another web port, or the unit listens a `PORT_STEP`
   multiple above a default port while a default port has no listener of its own) → exit 6.
2. **API:** `curl -fsS --max-time 5 http://127.0.0.1:3100/health` → 200, retried every 3 s until
   the deadline (the migration runs before the api listens). Then `/ready` → 200.
3. **Supervisor:** `http://127.0.0.1:7091/health` → 200.
4. **Worker:** two parts.
   - *Strong:* a `node` process whose `/proc/<pid>/cwd` resolves (`realpath`) to
     `<root>/apps/worker` is in the unit's cgroup (`/proc/<pid>/cgroup` contains
     `rakazo.service`), and started after `T0_MS`. The command line cannot identify it: api,
     worker and supervisor all run `dev-watch.mjs src/index.ts` → `tsx/cli watch src/index.ts`.
     pnpm runs each package's `dev` script in the package directory, and neither `dev-watch.mjs`
     nor `tsx watch` changes the working directory, so only the worker's processes have that cwd
     (T3 pins this).
   - *Weak, supporting only:* `/tmp/rakazo-worker-health.json` exists, is owned by `ubuntu`, and its
     `heartbeat` (epoch ms) is greater than `T0_MS`, read with `node -e`. The path is a fixed,
     machine-wide name (`WORKER_HEALTH_FILE` in `apps/worker/src/health.ts`), so any other worker
     running as `ubuntu` on the VM (another checkout's `pnpm dev`, a hand-started worker) writes the
     same file. P2 confirms that no worker process runs outside `rakazo.service`, and the smoke test
     repeats that check. If one does, the heartbeat part is reported as "⚠ not conclusive (another
     worker on this VM)" and does not count either way; the strong part still decides.
   The journal cursor `T0_CURSOR` is used only for the journal scan; the heartbeat needs a
   wall-clock time.
5. **Ports in the unit:** for each of 5173, 3100 and 7091 (the defaults; P2 refuses any other
   value), the listening PID's
   `/proc/<pid>/cgroup` contains `rakazo.service`, and the listen address is loopback. This catches
   the silent move to 5183 and a `RAKAZO_DEV_HOST` that exposes 5173.
6. **Web root:** `GET http://127.0.0.1:5173/` → 200 with `<script type="module"`.
7. **Module graph** (`smoke-dev.mjs`): start at `/`, collect `<script type="module" src>` entries,
   fetch each, parse static imports, re-exports and `import("…")` specifiers, and queue every
   same-origin path (`/src/…`, `/@fs/…`, `/@id/…`, `/node_modules/.vite/deps/…`), breadth first,
   concurrency 8, guard at 5000 modules. Fails on any non-2xx response or a body containing
   `Failed to resolve import`, `Pre-transform error` or `does the file exist?`. A 504
   `Outdated Optimize Dep` is retried up to 3 times after 2 s, then the crawl restarts from `/`
   once. Fixed canaries are always fetched. Their `/@fs` paths are built from the resolved
   `RAKAZO_UPDATE_ROOT` (`realpath`), never hard-coded, starting with
   `/@fs<root>/packages/chat-ui/src/markdown-math.web.tsx`; on the VM `<root>` is
   `/home/ubuntu/rakazo`, and T4 and T5 run the same code with their own root. Output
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
    targets, equals the pre-stop reading; or, when the unit was not active before the stop and
    `RAKAZO_DEV_TAILNET=1`, is what the unit sets. A difference → exit 7.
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
  - A repair run (`OLD == NEW`) with a due deferred migration exits 2 without `--apply-deferred`;
    with `down-since` present or the unit inactive, the message names `--apply-deferred` and
    `rollback-vm.sh`.
  - `WEB_PORT`, `API_PORT` or `SUPERVISOR_PORT` set to a non-default value → exit 2 before `stop`
    (and `--probe` reports `other` without printing the value); set to the default → the run
    proceeds.
  - The `pnpm` shim modifies a tracked file during install → the file is restored after step 8,
    the summary names it, and the next run's preflight passes.
  - **Self-overwrite:** `NEW` replaces `update-vm.sh` and `lib.sh` with versions that `exit 99`
    and differ in length; the run still completes with `OLD`'s behaviour and exit 0. The same for
    `rollback-vm.sh` across `reset --keep`. A run started from the checkout
    re-execs from the copy directory (checked in the shim log).
  - **Backend gate:** for each refused setup (no `DATABASE_URL` while the config says `compose`;
    URL port not the published port; database name differs from `POSTGRES_DB`; migration URL
    names another database; `RAKAZO_DEV_RUN_WITH` set; non-loopback host) → exit 2 before any
    `stop`. A changed Postgres container ID after the stop → exit 4 and no `docker run`, ever.
  - **Ports:** a foreign holder before the stop → exit 2, no `stop`. A unit-cgroup holder after the
    stop → `systemctl --user kill` only, then success. A foreign holder appearing after the stop →
    exit 6, no start, a `RAKAZO IS DOWN:` last line, and `down-since` written.
  - **Serve:** the `tailscale` shim is only ever called with `status`/`serve status` arguments. A
    differing Serve reading after the start → exit 7. The shim keeps Serve's state as T5 saw it:
    a plain stop turns 5173 off, the unit-scoped kill does not (and exits non-zero, as with
    `KillMode=mixed`, which the run survives). After exit 10, the next update passes the Serve
    check (0); so does a rollback after exit 8 left the unit failed. With the unit down before the
    run and the start pointing Serve elsewhere → still exit 7.
  - **Restart=on-failure** (the shim unit has the live unit's settings and emulates systemd's
    automatic restart, one start every few queries): a crashing start on `NEW` with a new
    `-- deferred` migration → exit 8 after exactly one start, the migration still only seen; the
    runtime drop-in was loaded before the start and is gone after the run. With `daemon-reload`
    failing (no drop-in), the pending `auto-restart` is caught and the unit stopped before
    systemd's start (exit 8); a restart that already ran (`NRestarts` grew, unit active again) →
    unit stopped, exit 8. The same for `rollback-vm.sh`'s start.
  - **Ports taken late:** a foreign listener appearing during install → exit 6, no start,
    `RAKAZO IS DOWN:`, `down-since` code 6. `dev.mjs` moving to 5183/3110/7101 at the start (seen
    from its journal line, or from the unit's listeners alone) → the unit is stopped, exit 6,
    well before the smoke deadline.
  - Dirty tracked file → exit 2, nothing else runs. An untracked `.env.bak-x` → the run proceeds,
    and the file's hash is unchanged.
  - Not a fast forward → exit 3 before `stop`.
  - **Pinned `NEW`:** the `systemctl stop` shim pushes another commit to the bare remote, so
    `origin` moves between steps 2 and 6. The run ends with `HEAD` equal to the SHA pinned in step
    2 (as recorded in `last-run`), not the later commit; no `git fetch` or `git pull` appears in the
    git trace after step 2; the summary names the pinned SHA. The next run picks up the later
    commit.
  - **Update → rollback → update, remote unchanged:** after an update to `NEW` and a code-only
    rollback, `HEAD` is on branch `main` at `OLD` (`git symbolic-ref` succeeds), `rolled-back`
    names `NEW`, and no shim or git trace shows `switch`/`checkout` while the unit is active. The
    next `update-vm.sh` exits 2 before any `stop`. With `--allow-rolled-back` it runs as a normal
    update (not a repair run): one start, the earlier `NEW_DEFERRED` listed as **held back again**
    (the rollback's `docker` shim log shows the `DELETE` on `_deferred_migrations` after the stop,
    naming only that migration), `HEAD == NEW` on `main`, `rolled-back` deleted.
  - **Update → rollback → update → rollback:** continuing the case above, a second code-only
    rollback succeeds, again forgets the same name, and ends on `main` at the first `OLD`; at no
    point does a start happen with that migration recorded as seen while `HEAD` lacks it. With the
    shim reporting that migration as applied in `_prisma_migrations` (a manual restart), the
    rollback exits 2 before any `stop` and names `--restore-db`.
  - **Update → rollback → update, remote moved:** as above, then a new commit `NEW2` is pushed.
    The next update needs no flag, exits 0 on `main` at `NEW2`, classifies the run as an update
    (`OLD != NEW`), and starts once.
  - **Detached by hand:** with `HEAD` detached at `OLD`, the update makes no git change before the
    `stop`, reattaches `main` after it, and ends on `main` at `NEW`. With local `main` not an
    ancestor of `NEW` → exit 3 before `stop`.
  - **`DUE_DEFERRED` query:** with the `docker` shim reporting that `_deferred_migrations` does not
    exist, `DUE_DEFERRED` is empty and the run proceeds; with neither table, the summary says
    "fresh database"; with the query failing → exit 2 before `stop`. The query runs through
    `exec -T postgres` (or `docker exec rakazo-dev-postgres`), never with a URL on the command line,
    and contains `READ ONLY`.
  - Empty dump, `pg_dump` failing, or `pg_restore --list` failing → exit 4, no partial file, one
    start on `OLD`.
  - `pnpm install` failing → exit 5, `HEAD == OLD`, then install, generate, one start and smoke.
    The same with `OLD`'s smoke failing → exit 7; with the unit failing → exit 8.
  - **Exit 9:** `pnpm install` fails on `NEW` and then fails twice more on `OLD` (the rollback's
    attempt and its retry) → exit 9; the `systemctl` shim shows no `start` or `restart` after the
    `stop`; `HEAD == OLD` on `main`; `deps-untrusted` and `down-since` written; the last line starts
    with `RAKAZO IS DOWN:`. The same when `db:generate` is the one failing. The same when the
    script is killed with SIGTERM during step 7: the trap does not start the unit. A following
    run with working shims installs and generates before its single start, then clears the
    marker. In the SIGTERM case (tree left on `NEW`, remote unchanged), that run uses the marker's
    `OLD`: `last-run` names the first `OLD`, the run is an update rather than a repair run, its
    `NEW_DEFERRED` is held, and `rollback-vm.sh` without `--to` targets the first `OLD`.
  - Worker heartbeat older than `T0_MS` → that check fails. No process with cwd
    `<root>/apps/worker` in the unit's cgroup → the check fails even with a fresh heartbeat, also
    when api and supervisor processes with the same `dev-watch.mjs src/index.ts` command line are
    present (fake `/proc` via `RAKAZO_UPDATE_PROC`). A worker process outside the unit →
    the heartbeat part is reported as not conclusive.
  - The `/@fs` canary URL is built from `RAKAZO_UPDATE_ROOT` (the temp repo's path appears in the
    `smoke-dev.mjs` request log; `/home/ubuntu/rakazo` does not).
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
  `apps/web/index.html`; the canary file exists. For the worker check: the `dev` script of
  `apps/worker`, `apps/api` and `infra/sandboxes/supervisor` is `node <relative>/scripts/dev-watch.mjs
  src/index.ts` (so the command line cannot tell them apart and pnpm runs each in its package
  directory), and `dev-watch.mjs` spawns `tsx watch` with no `cwd` option. For the ports: `dev.mjs`
  calls `choosePorts()` only when neither `WEB_PORT` nor `API_PORT` is set, and the supervisor
  reads `SUPERVISOR_PORT` with 7091 as default. For the rollback: `heldBackMigrations` records
  first sightings with `ON CONFLICT DO NOTHING` in `_deferred_migrations (name …)`.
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
     Also expect the smoke test to pass on `OLD`, `HEAD` on branch `main` at `OLD`, no branch
     database (`OLD` is an ancestor of `origin/main`, so it has no migrations missing from it), and
     the rollback summary to list the held migration as forgotten (its `_deferred_migrations` row
     gone). **Then update again:** `update-vm.sh` with `origin/main` unchanged exits 2 without
     stopping anything. Push a fix commit to the scratch remote and run `update-vm.sh`: exit 0, on
     `main` at the fix, the migration held back again at its single start (one migration run in the
     journal), and the smoke test passes. **Then roll back again:** `rollback-vm.sh` succeeds, the
     dropped column still exists, and the smoke test passes on the first `OLD`.
  3. **Restore** (PR B): `rollback-vm.sh --restore-db --yes-lose-writes-since <stamp>`. Expect
     the catalog snapshot (section 12) to match the dump's `.meta`, `_prisma_migrations` back to
     its pre-update count, `/ready` → 200 (the runtime login works), a login and one read in the
     app, and the original database kept under its `_prerollback_<stamp>` name.
  4. Each forced failure from T1, on the real stack: exits 3, 4, 5, 6 (a listener started on 5173
     during the stop), 7, 8 and 9 (the rollback's install pointed at an unreachable registry with
     an empty store). Check the service and shim-Serve state after each. Also record the Serve
     state (the shim's calls) after a plain `systemctl --user stop rakazo.service` and after the
     unit-scoped SIGKILL: whether `serve --https=<port> off` was called. That result replaces the
     "normally" in section 6, in the README. **First rehearsal:** a plain stop calls
     `serve --https=5173 off`; the SIGKILL does not (section 6). It found three bugs, fixed since
     and covered by T1: a crash on `NEW` looped under `Restart=on-failure` (exit 7 after 300 s
     instead of 8, with up to 29 migration runs; section 7.1); a port taken during the backup or
     install made `dev.mjs` move to 5183/3110/7101 (exit 7 after 300 s instead of 6; step 10); and
     a run starting while the unit was down failed the Serve check on a healthy app (section 6).
     Repeat step 4 with the fixes before P4.
     **Re-test, 2026-12-05, `main` at e8370d6** (scratch VM `rakazo-scratch-t5`, now deleted; the
     full report is shared outside the repo). Bugs A, B and C are fixed (PR #32): F6 and F6b exit 6,
     F8 exits 8 in 9 s with `NRestarts` 0 and the deferred migration held, and the recoveries exit
     0. F9 was run only as the generate variant (`pnpm db:generate` failing on `NEW` and again on
     `OLD`): exit 9, `HEAD` back on `OLD`, never started, deps-untrusted and down-since written,
     recovery exit 0. **Known caveat, accepted:** the install-twice variant (`pnpm install` failing
     on `NEW` and again on `OLD`) has never been reproduced on real pnpm and systemd; only T1
     covers it, with shims. Both variants share the `install_and_generate` path. It is not counted
     as a pass; it is an accepted known gap for T6, not a blocker.
  5. The phase-2 numbers, if D2 is (b) or (c): the size and pull time of the fork's app image, and,
     only if the build fallback is kept, the time and peak memory of the Compose image build on a
     VM of the same size (section 13).
- **T6, first live run (Nat), only after P1–P4.** Nat runs `update-vm.sh`, reads the summary, and
  opens the app on the phone. This is the deploy. No session does it.
  Command: the README's "Run an update". The first attempt, 2026-12-06, used `sudo -u ubuntu -i bash -c`,
  which expanded `$d` and `$f` early (`bash: line 1: /: Is a directory` x5): exit 1 before the
  script ran, nothing changed.
- **T7, rollback drill (Nat, optional).** `rollback-vm.sh` right after T6, then `update-vm.sh
  --allow-rolled-back` again (T6's commit is still `origin/main`). The rollback forgets anything T6
  held back, and the re-update holds it back again (section 7.2).

### 11.3 T6 findings (2026-12-06)

1. **Run 2, exit 2.** tailscaled's Tailscale Serve listeners on the tailnet address
   (`%tailscale0:5173`) carry no pid in `ss`, so the port check counted them as a foreign holder.
   Fixed in PR #36: `listeners()` keeps only loopback and wildcard addresses.
2. **Run 3, exit 7.** `worker_processes()` matched on `comm`, but Node renames its main thread to
   `MainThread`, so the worker was never found. Fixed in PR #37 (match on `cmdline`, or `cwd` plus
   the unit's cgroup), together with the summary's "applied now" line.
3. **Cold boot.** After the host reboot (~02:15Z) the unit's first start was killed at 02:25:46Z
   in `ExecStartPre` (`docker compose ... up postgres -d --wait`) while Postgres was still becoming
   healthy: the unit sets no `TimeoutStartSec`, so systemd's 90 s applied. `Restart=on-failure`
   brought it up at 02:26:10Z (`NRestarts=1`). Not caused by the update, but a cold boot should not
   depend on a retry. Fix: the fork drop-in `scripts/self-host/systemd/rakazo.service.d/10-cold-boot.conf`
   (`TimeoutStartSec=300`, about three times what that boot needed), which leaves `unit_hash`
   unchanged; optionally `--wait-timeout 240` on `ExecStartPre`, which changes it (redo P2).
   README "Cold boot". Installing it on the VM is Nat's step.
4. **Why T5 missed 1 and 2.** T5 ran with shims: a Tailscale shim that bound no tailnet listener
   and processes whose `comm` was `node`. T1 now models both as the VM shows them.
5. **T6 exit 0 is still to be shown** on the next real deploy (a new `origin/main`), not on a
   repair run.
6. **README command (review of PR #35).** The `git show origin/main:... > file` loop did not stop on
   a failed `git show`, and the `mktemp -d` directory was never removed. The update and rollback
   commands now check each file is non-empty (else `could not fetch <file>`, exit=1, nothing runs)
   and remove the directory on exit with a `trap`.

Until T5 step 2 passes, nothing in this plan, the README or a summary may say that the code-only
rollback works. The same applies to the restore until T5 step 3 passes.

## 12. Rollback (`scripts/self-host/rollback-vm.sh`)

Inputs: `last-run` (gives `OLD` and the dump) or `--to <sha> --dump <path>`. Same lock, re-exec,
preflight, backend gate and secret rules as the update.

**Code-only rollback** (default; PR A). Use it when the new code is broken and the database is
fine. It is safe while the update's held-back migrations have not been applied, which is exactly
what section 7 protects. It also depends on the T5 step 2 result.

1. **Preflight** as the update's, plus: `GONE` = migration folders in the commit being rolled back
   from whose `migration.sql` starts with `-- deferred` and which `OLD`'s tree lacks (`git ls-tree`
   on both commits; this covers `--to` as well as `last-run`). A read-only query, run like the
   update's `DUE_DEFERRED` query, checks whether any name in `GONE` is applied in
   `_prisma_migrations` (a manual restart or reboot applied it). If so, the code-only rollback is
   **refused** with exit 2 before anything stops: `OLD` would read what that migration dropped.
   The message points at `--restore-db` (PR B) or, before PR B, the manual restore with Nat.
2. Read Serve, stop the unit, wait for ports (same as update steps 3–4). Then **forget the
   held-back migrations**, inside the Postgres container, in one transaction:
   `DELETE FROM "_deferred_migrations" WHERE name = ANY(<GONE>)`, the statement `forgetHeldBack` in
   `deferred-migrations.ts` runs after a failed migration run, guarded by the same "not applied"
   check (if it now finds one applied, the transaction rolls back, the trap restarts the unit on
   the unchanged tree, exit 2). Names in `OLD`'s own folder are never touched. The names go in the
   run log and the summary.

   Why forget instead of refusing later rollbacks: without it, `GONE` stays "seen", so the next
   update (a fix commit, or the same `NEW` with `--allow-rolled-back`) applies it at its first
   start (`INSERT … ON CONFLICT DO NOTHING RETURNING` returns nothing for a known name), while that
   run's `OLD` is still the pre-`NEW` commit. A second code-only rollback would then put `OLD` on a
   database missing what it reads, with a summary showing nothing held. Forgetting returns the
   database to what it would be had the rolled-back run never started, which is also what
   `--restore-db` achieves, and keeps every later rollback safe by the normal rule. Refusing
   instead would take the code-only rollback away exactly when a fix commit fails too. The rows
   are migration metadata only; the schema and data are untouched.
3. Set the `deps-untrusted` marker (recording `OLD`). If `HEAD` is detached (by hand), `git
   switch main` now, while the unit is stopped. Then `git reset --keep OLD` on `main`, the same command the exit-5 path
   uses. `main` stays a branch, now behind `origin/main`, and `HEAD` is never detached. Write
   `~/.local/state/rakazo-update/rolled-back` with the commit rolled back from (the `NEW` of
   `last-run`, or the `HEAD` before this step with `--to`), `OLD` and the time. The next
   `update-vm.sh` refuses with exit 2, before stopping anything, while `origin/main` is still that
   commit, and goes ahead once a later commit is merged (step 2). So the bad commit is not
   installed again without anyone noticing, and nobody has to touch git while the unit runs.
4. `pnpm install --frozen-lockfile`, `pnpm db:generate`, then clear the marker. If either fails
   (after one retry), the unit is not started: exit 9, as in section 3.1.
5. One start, then the full smoke test (section 9; no cache retry). The summary lists the
   forgotten names: "held back again at the next update".

The README's rollback and recovery sections contain no `git switch`, `git checkout` or
`git reset` for a person to run while the unit is active. Every move of the tree happens inside
one of the two scripts, between a stop and a start.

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
4. Code-only steps 3–5 (nothing to forget: the restored database predates `NEW`). The start's migrate runs `provisionRuntimeRole`, which grants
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

## 13. Phase 2: serve a production build instead of `pnpm dev`

Phase 1 keeps `pnpm dev`. Phase 2 replaces it with built code. Revision 2 assumed a fork-only
launcher. Upstream already ships a production stack, so this section compares the two and picks
one. The detailed design is PR C's (section 15); what is fixed here is which stack, why, what it
costs, and what Nat has to do.

### 13.1 What upstream ships

- **`infra/compose/docker-compose.yml`** (source checkout, `docs/self-host.md` "Docker Compose"):
  `postgres` (`postgres:18`, named volume `postgres`), `migrate`, `api`, `worker`, `web`,
  `supervisor`, `computer`, `data-init`. The app services are **built** from
  `infra/compose/Dockerfile` (`build:` only, no `image:`, so nothing can be pulled). `migrate` runs
  `pnpm db:deploy` once as the database owner (`POSTGRES_USER`) and exits; `api` and `worker`
  connect as `rakazo_app` with `POSTGRES_APP_PASSWORD`, and `api` starts only after `migrate`
  succeeded. The `web` container runs `vite preview --host 0.0.0.0` *inside* the container but is
  published on `${RAKAZO_WEB_BIND:-127.0.0.1}:5173`; `api` on `127.0.0.1:3100`; the supervisor has
  no host port. Health checks: `api` `/health`, `worker` `dist/health-check.js`. The worker has
  `stop_grace_period: 50m`, so a recreate waits for running jobs. The app services have no restart
  policy.
- **`docker-compose.prod.yml`** with **`deploy-main.sh`** (`docs/self-host-production.md`): the
  same services with a pullable `image: ${RAKAZO_IMAGE}:${RAKAZO_IMAGE_TAG}`, plus Caddy publishing
  80 and 443 on all interfaces, and E2B computers by default. `deploy-main.sh` fetches under a lock
  and pins the target revision, pulls `<image>:sha-<commit>` (building only if the pull fails), runs
  `compose run --rm migrate` with `RAKAZO_DEPLOYED_MIGRATIONS` set from `.last-deployed-revision`,
  replaces api, web and worker one by one behind their health checks, checks
  `https://$RAKAZO_HOST/health`, and rolls back automatically by retagging the previous image.
- **`docker-compose.images.yml`** (`install-images.sh`, no checkout): pulled images, Compose
  project `rakazo`, its own `pgdata` volume on Postgres 16.
- **`docs/self-host-upgrading.md`:** Compose upgrades are `pull` plus `up -d --wait` (or a rebuild
  on the `local` tag); source checkouts are "pull, rebuild, `pnpm db:migrate`, restart".
- **Fork CI already publishes images.** `ci.yml`'s `publish-server-image` job runs on every push to
  `main`, with no repository guard, and publishes to `ghcr.io/<owner>/<repo>/app`, derived from
  `github.repository`; for the fork that is `ghcr.io/nat-d/rakazo/app:sha-<commit>`. Not yet
  confirmed: that this job succeeds on the fork (GitHub runners, multi-arch, no Depot), how long it
  takes, and whether the package is public. A private package needs a pull token on the VM, which
  is a secret and Nat's.

Not usable as they are:

- `docker-compose.prod.yml` with `deploy-main.sh`: Caddy publishes 80/443 publicly (the fork rules
  out public ingress), the health check goes through Caddy's public name, the script runs
  `sudo docker`, uses `git reset --hard`, appends a generated `POSTGRES_APP_PASSWORD` to `.env`
  (this plan never writes `.env`), and expects the CI forced-command setup. Its *patterns* are
  reused: pinned revision, a migrate container with `RAKAZO_DEPLOYED_MIGRATIONS`, a health gate,
  and rollback by retagging.
- `docker-compose.images.yml`: a different Compose project and an empty Postgres 16 volume, not
  the VM's database.

### 13.2 The candidates compared

- **(A) Fork-only launcher** (revision 2): `scripts/self-host/start-prod.mjs` plus the standalone
  server, on the host, under the existing unit.
- **(B) Upstream `docker-compose.yml`, images built on the VM.**
- **(C) Upstream `docker-compose.yml`, app image pulled from the fork's CI.** A fork-only overlay
  file adds `image: ghcr.io/nat-d/rakazo/app:sha-<NEW>` to the services built from
  `infra/compose/Dockerfile` (`migrate`, `api`, `worker`, `web`); the update pulls and starts with
  `--no-build`. The `supervisor` image has its own Dockerfile; PR C settles whether it is pulled
  too or built once.

| | (A) fork launcher | (B) Compose, built on VM | (C) Compose, pulled image |
| --- | --- | --- | --- |
| Build on the VM per update | web about 2.0 GB and api/worker about 1.4 GB peak (hub figures below), one after the other; estimated 1–3 min on the VM | the same builds inside BuildKit, plus a full `pnpm install` in the image: at least the same peak memory plus daemon overhead; several minutes, longer for the first build; 5+ GB free disk and a build cache (`deploy-main.sh` keeps 8 GB) | none; one image pull (size and time measured in T5) |
| When the build happens | with the unit stopped (it rewrites `dist/` under the running processes), unless a second directory is added (phase 3) | before the stop: running containers do not read the checkout | in CI, before the update starts |
| Downtime per update | build + migrate + start, about 2–4 min | migrate + recreate, about 1 min, plus the worker's drain | as (B) |
| Postgres | unchanged (phase 1's backend) | `compose` backend: the same `postgres` service and volume, provided the stack runs under the Compose project P2 recorded; no data move. `managed` backend: a one-time dump and restore into the Compose volume, which is a data migration for Nat. Both are Postgres 18 | as (B) |
| Database logins | as today | owner for `migrate`, `rakazo_app` for api and worker. `migrate` creates `rakazo_app` with `POSTGRES_APP_PASSWORD`, which Nat adds to `.env` if it is missing | as (B) |
| Deferred migrations | the launcher computes `RAKAZO_DEPLOYED_MIGRATIONS` itself, and still migrates on every start | migrations run only in the `migrate` container, once per update, with `RAKAZO_DEPLOYED_MIGRATIONS` from the last deployed revision, as `deploy-main.sh` does. Restarting api, worker or web is no longer a migration run, which removes most of section 7.2. A plain `up` with dependencies would run `migrate` again without the variable; PR C's unit and overlay must avoid that, including after a reboot | as (B) |
| Env and URLs | the launcher copies `dev.mjs`'s derivation of `WEB_ORIGIN`, `BETTER_AUTH_URL`, `API_PROXY_TARGET`, `SANDBOX_SUPERVISOR_URL` and `RAKAZO_ALLOWED_HOSTS` from the tailnet name: fork code upstream never tests | Compose passes them from `.env`, and upstream keeps that list in sync (`compose-env.test.ts`). Nat sets `WEB_ORIGIN`, `BETTER_AUTH_URL`, `API_URL` and `RAKAZO_HOST`/`RAKAZO_ALLOWED_HOSTS` to the tailnet name once, as `docs/self-host-clients.md` ("Connecting a phone over Tailscale", the host `tailscale serve` variant) describes. Also required: `POSTGRES_PASSWORD`, `POSTGRES_APP_PASSWORD`, `SCREEN_PROXY_SECRET`, `SANDBOX_SUPERVISOR_TOKEN`. `env-probe.mjs` checks set or unset only | as (B) |
| Serve target | `127.0.0.1:5173` (standalone server) | web `127.0.0.1:5173` (`RAKAZO_WEB_BIND` default), api `127.0.0.1:3100`: unchanged | as (B) |
| Who turns Serve on | the launcher replaces `dev.mjs`'s toggle, or Serve becomes persistent | nothing toggles it: Serve must be a persistent setting Nat makes (D3) | as (B) |
| Data directory | as today | `data/` mounted at `/data`; `data-init` chowns it to uid 1000 (P2 confirms `ubuntu` is 1000) | as (B) |
| New fork code | a launcher (estimated 300+ lines) duplicating `dev.mjs`, plus tests | one Compose overlay and the update script's Compose path | as (B), plus choosing the image tag |
| Rollback | rebuild `OLD` | retag the previous image, kept locally | as (B) |

### 13.3 Choice: (C), with (B) only as a fallback

**(C) is chosen.** It runs the stack upstream maintains and tests: its Dockerfile, its environment
list, its migrate container with a separate owner login, its health checks. Nothing builds on the
VM, so P2's memory numbers no longer decide whether phase 2 is possible. The image exists before
the stop, so downtime is one migrate and one recreate, which makes a phase 3 unnecessary.
Migrations stop being tied to restarts, which is the hardest constraint phase 1 works around. The
Serve target is unchanged.

**(B)** is kept only as the fallback when no image for the pinned `NEW` can be pulled, and only if
P2's numbers pass the rule below. Otherwise the update refuses, with nothing stopped, until CI has
published the image.

**(A) is rejected.** It copies `dev.mjs`'s environment handling into fork code that nothing
upstream tests, builds on the VM on every update with the unit stopped, and keeps "every start is
a migration run".

Rule for the (B) fallback, from P2's `nproc` and `free -m`: with less than 3 GiB available after
the dev stack is stopped, or no swap and 4 GiB total or less, building on the VM is not allowed.
For reference, the hub container measured these host builds (24 cores, 30 GB RAM; an upper bound
on speed that says little about the VM):

| Step                                                         | Wall time | Peak RSS (node processes) |
| ------------------------------------------------------------ | --------- | ------------------------- |
| `pnpm --filter @rakazo/web build` (lingui extract + `vite build`) | 14 s  | about 2.0 GB              |
| `turbo build --filter=@rakazo/api --filter=@rakazo/worker` (with deps) | 29 s | about 1.4 GB       |
| `apps/web/dist` size                                          | 52 MB (with sourcemaps) |             |

### 13.4 Cost estimate for (C)

- **PR C (plan, then implementation):** the overlay (tens of lines); the Compose path in
  `update-vm.sh` (wait for `sha-<NEW>`, pull, back up, stop the old stack, run `migrate` once with
  `RAKAZO_DEPLOYED_MIGRATIONS`, start api, worker and web without dependencies and wait for health,
  smoke, retag on rollback), estimated 200–300 lines with its T1 cases; a T5 rehearsal on a scratch
  VM. No upstream file changes (section 14).
- **One-time, by Nat (a deploy):** the unit change; `.env` additions (the URLs and the secrets the
  Compose file requires); a persistent Serve on 5173 (D3); letting the VM pull the fork's package
  (a public package, or a read token); for a `managed` backend, moving the data into the Compose
  volume.
- **Per update on the VM:** one image pull and about a minute of downtime, plus the worker's drain:
  Compose waits up to 50 minutes for running jobs (`stop_grace_period`), where `systemctl stop`
  cuts them off today. PR C decides whether the update waits or uses a shorter stop timeout.
- **Per merge in CI:** the fork's image publish. Its duration is unknown until measured; an update
  started before it finishes waits or refuses.
- **Unknowns T5 measures:** image size and pull time, the publish delay, and that the existing
  Compose volume and the `rakazo_app` provisioning work against the current database.

### 13.5 What stays the same in any phase-2 variant

- **Service worker.** Production registers `/sw.js`. The phone starts faster and survives brief
  API restarts. After an update, an open tab keeps the old build until the build-id handshake
  reloads it; the `webassets` volume keeps the asset archive. Switching back to dev mode leaves a
  service worker on the phone that needs "clear site data". That must be documented before
  switching.
- **`NODE_ENV=production`** may change cookie and CSP behaviour, which is rehearsed first.
- **Smoke test.** The module-graph crawl becomes a fetch of `index.html` plus its `/assets/*.js`;
  the supervisor and worker checks read Compose health instead of host ports and the heartbeat
  file.
- **Serve.** Nothing in phase 2 runs `tailscale serve` or `tailscale funnel`; the persistent
  setting is Nat's (D3).

**Recommendation: phase 1 now; phase 2 as (C) via PR C, after phase 1 has run cleanly a few times
and the fork's image publish has been confirmed.** Phase 1 closes the incident class without a
unit change. (C) is the right end state: a broken import fails the image build in CI, *before*
anything on the VM stops, which is exactly the kind of error that reached Nat's phone.

## 14. Fork-only, small and isolated

- New files only: `scripts/self-host/*` and `.github/workflows/self-host.yml`, plus this plan. No
  upstream file changes: not `scripts/dev.mjs`, `scripts/backup.sh`, `scripts/restore.sh`, the
  Vite config, any `package.json`, `ci.yml`, or `docs/self-host*.md`. Phase 2 (PR C) adds one
  fork-only Compose overlay beside, never inside, upstream's `infra/compose/` files.
- Upstream behaviours the scripts depend on are pinned by T3, so drift fails the merge PR's CI
  instead of the VM.
- Nothing is proposed upstream. No timer, cron job or git hook is added.

## 15. Delivery: four PRs

- **PR S (implementation, first):** `smoke-dev.mjs`, T2 in `self-host.test.mjs`, the workflow, a
  short README section on running it by hand (`node scripts/self-host/smoke-dev.mjs --root
  <checkout>` against `127.0.0.1:5173`), and T4 in the test lane. It stands alone: no git, systemd,
  database or Serve, nothing gated on P1–P4, read-only against loopback. It is the direct
  regression check for the incident, and it is useful before PR A exists: whoever updates the VM
  by hand today can run it after the restart and see the `Failed to resolve import` failure the
  phone saw. Splitting it out also takes about a third of the review surface off PR A.
- **PR A (implementation):** `update-vm.sh`, `lib.sh`, `env-probe.mjs` (including `--probe`),
  the **code-only** `rollback-vm.sh`, the rest of the README, T1 and T3. The README says the
  database restore is manual for now: the dump exists, and a restore is Nat's decision, carried
  out by hand with Nat.
- **PR B (implementation):** `rollback-vm.sh --restore-db` (section 12) with its T1 cases and T5
  step 3. It merges only after T5 step 3 passes.
- **PR C (plan only):** phase 2 on upstream's `docker-compose.yml` with the fork's CI images
  (section 13, option C), after phase 1 has run cleanly a few times, the fork's image publish has
  been confirmed, and only if D2 says so.

Why split there and not elsewhere:

- The restore is the only destructive code in this plan, and it needs its own proof (T5 step 3). It
  should not delay the fix for the incident class, and it should get a review of its own.
- The code-only rollback stays in PR A. It reuses every step of the update (stop, ports, install,
  generate, one start, smoke), adds about 60 lines with the forgetting step, and T6 should not happen without a rehearsed
  way back. Splitting it out would make the first live run rely on an untested manual procedure.
- *Against splitting at all:* one review would see the whole lifecycle. But section 12 is already
  specified here, so PR B's design is reviewed now and only its implementation later.

**If PR A grows**, these are cut first, in this order, each with the simpler behaviour that
replaces it:

1. Detached-`HEAD` handling: preflight refuses any detached `HEAD` (exit 2) and the README says to
   ask Nat, who moves it with the unit stopped.
2. `--apply-deferred`: a repair run with due deferred migrations is always refused; the message
   names `rollback-vm.sh`, or a restart by Nat that knowingly applies them.
3. The `rolled-back` marker and `--allow-rolled-back`: the rollback summary and the README say not
   to run `update-vm.sh` again until a fix is merged.

Never cut: stop before the tree moves, the pinned `NEW`, the backup, the `deps-untrusted` marker
and exit 9, the one-start rule, the forgetting step of the code-only rollback, the smoke test, and
the secret rules.

**If T5 step 2 fails before PR B exists** (`OLD` cannot start on a database `NEW` migrated), PR A
still merges, but `rollback-vm.sh` offers no code-only rollback: it refuses with exit 2 and names
the restore. T6 then waits for PR B and T5 step 3, because the first live run must have a
rehearsed way back (P4). Until then the VM is updated by hand as today, with PR S's crawler run
after the restart.

## 16. Decisions for Nat

At most three, and D1 only if P1 finds upstream. Other choices are fixed in the design: who may run the script (Nat, or a bot that Nat
told to run it for a specific merge), and no automatic rollback once a start has happened (exit
7/8: Nat decides).

- **D1, which remote the VM tracks (only if P1 shows `origin` is upstream; otherwise there is no
  D1).** (a) Point `origin` at `Nat-D/rakazo` (recommended: the
  script pulls the fork's reviewed `main`, where the script lives, and `dev.mjs` compares
  migrations against the same `origin/main`). (b) Keep upstream `origin` and add a `fork` remote.
  `dev.mjs` would then compare against upstream's `origin/main` and could give the VM a branch
  database, so (b) is not workable without upstream changes. Either way, the switch is a one-time
  deploy by Nat (P1).
- **D2, dev server or production build.** (a) Phase 1 only. (b) Phase 1 now, then phase 2 via PR C
  on upstream's Compose stack with images pulled from the fork's CI (section 13, option C;
  recommended). Choosing (b) means Nat later does the one-time steps in section 13.4: the unit
  change, the `.env` URLs and secrets, a persistent Serve (D3), and letting the VM pull the fork's
  package (public, or a read token). (c) Phase 2 right away (not recommended: no rehearsal, a unit
  change, a database move for a `managed` backend and the service worker at once). The fork-only
  launcher is no longer offered (section 13.3).
- **D3, who owns Tailscale Serve.** Today P2 shows either (a) `dev.mjs` with
  `RAKAZO_DEV_TAILNET=1`: Serve is off during every update and stays off after exit 6/8, or (b) a
  persistent hand-made Serve: the phone sees a proxy error while the app is down. Phase 1 changes
  neither and works with both; the script never changes Serve. The decision is whether to keep the
  current owner (recommended for phase 1), and, if D2 is (b), whether Nat makes Serve a persistent
  setting on 5173 before phase 2, which phase 2 needs because nothing toggles it any more. Any
  change to Serve is made by Nat.

## 17. Risks and containment

| Risk | Containment |
| ---- | ----------- |
| A held-back deferred migration is applied early, ending the safe code-only rollback window | At most one start on `NEW` while anything is held (section 7.1). No cache retry when step 2 or the first start's journal shows a held migration; the cache is cleared before the single start instead. Repair runs with due deferred migrations need `--apply-deferred`. T1 asserts that no second start happens. |
| Restarts that are migration runs (section 7.2): step 10's start, the cache retry, the trap restart after exit 3/4, the exit-5 rollback, `rollback-vm.sh`, a repair run, manual restarts, reboots | Each is listed in section 7.2 with what it can apply. Restarts on `OLD` cannot apply `NEW`'s deferred migrations. The exit-4 restart runs without a fresh backup, and the summary names the previous dump. Manual restarts and reboots are outside the script and unchanged from today; the README says so. |
| A code-only rollback's `OLD` cannot migrate against a database migrated by `NEW` | T5 step 2 must pass before T6 (P4). If it fails, the code-only rollback is not offered and Nat is told before T6. |
| Script rewritten mid-run by `merge --ff-only` or `reset --keep` | It runs from a private copy, with the body in `main` (section 3.4). T1 tests it. |
| Wrong database backed up, or a second Postgres started | P2 backend gate plus a check on every run (section 4.1). The dump targets the database `DATABASE_URL` names. The container ID is checked across the stop, and the script never runs `docker run`. |
| Tailscale Serve toggled off by stop and on by start (`RAKAZO_DEV_TAILNET=1`); normally off after exit 6/8/9; left on if `dev.mjs` is killed before its exit handler | Documented (section 6); T5 step 4 records the real behaviour of a plain stop and of the kill. P2 records the owner. Serve is read before and after, and a difference is exit 7. The script never changes Serve. Changing ownership is D3. |
| App down after exit 6, 8 or 9 | Exit 6 is made unlikely by the preflight port check while the unit is still up. The unit-scoped kill handles the unit's own leftovers. Exit 9 needs an install failure on `NEW` and two more on `OLD`; the next update repairs it. `RAKAZO IS DOWN:` is the last line, `down-since` is recorded, and the runner relays it to Nat (section 3.3). |
| Restore leaves an empty or broken database | Restore into a temp database, verify, then rename. The old database is kept. PR B is gated on T5 step 3 (section 12). |
| Script deletes or changes untracked files (`.env`, `.env.bak-*`, `data/`) | Only `status --untracked-files=no`, `merge --ff-only <pinned SHA>`, `reset --keep` and `switch main` (only from a hand-detached `HEAD`, with the unit stopped) on a clean tree. No `clean`, `stash -u` or `checkout -- .`. T1 hashes an untracked file before and after. |
| A secret leaks into output or logs | No `set -x`. `env-probe.mjs` prints fixed tokens only, and credentials stay in the container environment. The journal is shown only filtered and cut short. T1 has sentinel tests, including `--probe`. |
| Ports move to 5183, or `RAKAZO_DEV_HOST` exposes 5173 | Preflight and P2 check the settings. The post-start check requires a loopback listener in the unit's cgroup on 5173/3100/7091. |
| Backup unusable | `pg_restore --list` check, non-empty file, atomic rename, `.meta` snapshot. T5 restores one. |
| Disk fills with dumps or run copies | Keep N dumps (default 10) and 20 run logs and copies, plus the disk preflight. |
| Two bots update at once | `flock`, shared by both scripts. |
| A merge lands during a run, so the run installs code it did not analyse | `NEW` is pinned to a SHA in step 2, the only fetch; step 6 runs `merge --ff-only "$NEW"`. T1 moves the remote between steps 2 and 6. |
| A rollback leaves a state that someone fixes by hand while the unit runs (moving the tree under `tsx watch`/HMR) | The rollback keeps `main` attached and moves it to `OLD` with the unit stopped; the next update refuses the same bad commit until a later one is merged or `--allow-rolled-back` is given. No message or README line tells anyone to run git while the unit runs. T1 and T5 run update → rollback → update. |
| The unit starts `OLD` (or `NEW`) on dependencies installed for the other | The `deps-untrusted` marker: the trap starts the unit only after install and generate for the current tree succeeded; otherwise exit 9, down, and the next update repairs it. |
| Worker check passes because of another worker's heartbeat, or fails because the worker cannot be told apart from api and supervisor | The check requires a process with cwd `<root>/apps/worker` in the unit's cgroup (T3 pins why that identifies it); the shared `/tmp` heartbeat is only supporting evidence, and P2 confirms no other worker runs. |
| A held-back migration applied by the update after a code-only rollback, breaking a second rollback | The code-only rollback forgets the rolled-back run's unapplied deferred migrations, so the next update holds them again; it refuses when one is already applied (section 12). T1 and T5 run update → rollback → update → rollback. |
| Upstream renames something the scripts rely on | T3 pins run in `self-host.yml` on every PR, including upstream merges. |
| VM still tracks upstream (unlikely: the incident pulled the fork's own `1845de9`) | P1, and preflight checks the origin URL (exit 2). D1 only if P1 finds upstream. |
| Long downtime | About 1–2 min, a single-user instance; phase 3 exists if this matters. |
