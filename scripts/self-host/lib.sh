# shellcheck shell=bash
# Shared by update-vm.sh and rollback-vm.sh (fork only). Sourced, never run. The design is in
# docs/plans/self-host-vm-update.md; the runbook is scripts/self-host/README.md.
#
# Rules every function here keeps: never print .env, environment values, unit Environment= values
# or connection strings; credentials stay inside the Postgres container; no `set -x`.

UNIT=rakazo.service
PORTS=(5173 3100 7091)
# dev.mjs's choosePorts(): when a default port is taken it moves all three by PORT_STEP, up to 49 times.
PORT_STEP=10
PORT_BLOCKS=50
# Runtime drop-in (never the unit file) that turns the unit's Restart= off for the script's own start.
RESTART_GUARD_NAME=zz-rakazo-update-no-restart.conf
SELF_HOST_FILES=(update-vm.sh rollback-vm.sh lib.sh smoke-dev.mjs env-probe.mjs)
MIGRATIONS_DIR=packages/db/prisma/migrations
DEFERRED_MARKER="-- deferred"
HOLDING_LINE="Holding back until the next migration run:"

# Paths. Every override exists for the tests (T1); on the VM none is set.
sh_paths() {
  RUN_USER=${RAKAZO_UPDATE_USER:-ubuntu}
  ROOT=${RAKAZO_UPDATE_ROOT:-/home/ubuntu/rakazo}
  STATE="$HOME/.local/state/rakazo-update"
  CONF="$HOME/.config/rakazo-update.conf"
  BACKUPS="$HOME/backups/rakazo"
  PROC=${RAKAZO_UPDATE_PROC:-/proc}
  HEARTBEAT_FILE=${RAKAZO_UPDATE_HEARTBEAT_FILE:-/tmp/rakazo-worker-health.json}
  WEB_BASE=${RAKAZO_UPDATE_WEB_BASE:-http://127.0.0.1:5173}
  SMOKE_TIMEOUT=${RAKAZO_UPDATE_SMOKE_TIMEOUT:-300}
  PORT_WAIT=${RAKAZO_UPDATE_PORT_WAIT:-30}
  RETRY_DELAY=${RAKAZO_UPDATE_RETRY_DELAY:-30}
  POLL=${RAKAZO_UPDATE_POLL:-2}
  KEEP_BACKUPS=${RAKAZO_UPDATE_KEEP_BACKUPS:-10}
  KEEP_RUNS=20
}

# Section 3.4: run from a private copy, so a merge or reset that rewrites these files cannot change
# the script while bash is reading it. Never returns.
reexec_from_copy() {
  local script=$1 here
  shift
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  sh_paths
  [[ -d $ROOT ]] || { echo "rakazo-update: $ROOT does not exist" >&2; exit 2; }
  ROOT=$(realpath "$ROOT")
  umask 077
  mkdir -p "$STATE"
  chmod 0700 "$STATE"
  local copy
  copy=$(mktemp -d "$STATE/run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  local file
  for file in "${SELF_HOST_FILES[@]}"; do cp "$here/$file" "$copy/$file"; done
  exec env RAKAZO_SELF_HOST_COPY="$copy" RAKAZO_UPDATE_ROOT="$ROOT" bash "$copy/$script" "$@"
}

# --- output -----------------------------------------------------------------------------------

SUMMARY=()
say() { printf '%s\n' "$*"; [[ -n ${RUN_LOG:-} ]] && printf '%s\n' "$*" >>"$RUN_LOG"; return 0; }
note() { [[ -n ${RUN_LOG:-} ]] && printf '%s\n' "$*" >>"$RUN_LOG"; return 0; }
sum() { SUMMARY+=("$*"); }
step() { STEP=$1; note "== step: $1 ($(date -u +%H:%M:%SZ))"; }
die() {
  local code=$1
  shift
  FAIL_REASON="$*"
  say "rakazo-update: $*"
  exit "$code"
}
cut200() { cut -c1-200; }
join_by() {
  local IFS=$1
  shift
  printf '%s' "$*"
}

open_run_log() {
  RUN_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
  RUN_ID="$RUN_STAMP-$$"
  RUN_LOG="$STATE/$RUN_ID.log"
  (umask 077 && : >"$RUN_LOG")
  note "rakazo-update $1 run $RUN_ID"
}

# Keeps the newest $KEEP_RUNS run logs and kept copies.
prune_runs() {
  local kind
  for kind in '*.log' 'run-*'; do
    # shellcheck disable=SC2012
    ls -1dt "$STATE"/$kind 2>/dev/null | tail -n +$((KEEP_RUNS + 1)) | while read -r old; do
      [[ $old == "${COPY_DIR:-}" ]] || rm -rf -- "$old"
    done
  done
}

# --- state files ------------------------------------------------------------------------------

state_get() { # file key
  [[ -f $1 ]] || return 0
  sed -n "/^$2=/{s///p;q}" "$1"
}
write_state() { # file key=value...
  local file=$1
  shift
  (umask 077 && printf '%s\n' "$@" >"$file.tmp") && mv -f "$file.tmp" "$file"
}
mark_deps_untrusted() { write_state "$STATE/deps-untrusted" "old=$1" "new=${2:-}" "at=$(date -u +%FT%TZ)"; }
clear_deps_marker() { rm -f "$STATE/deps-untrusted"; }
mark_down() { write_state "$STATE/down-since" "at=$(date -u +%FT%TZ)" "code=$1" "run=$RUN_ID"; }

print_markers() {
  if [[ -f $STATE/down-since ]]; then
    say "⚠ Rakazo has been down since $(state_get "$STATE/down-since" at) (exit $(state_get "$STATE/down-since" code))."
  fi
  if [[ -f $STATE/rolled-back ]]; then
    say "⚠ rolled back from $(state_get "$STATE/rolled-back" from | cut -c1-9) to $(state_get "$STATE/rolled-back" to | cut -c1-9) at $(state_get "$STATE/rolled-back" at)."
  fi
  if [[ -f $STATE/deps-untrusted ]]; then
    say "⚠ node_modules may not match the code (an earlier run stopped at $(state_get "$STATE/deps-untrusted" at)); this run installs before it starts anything."
  fi
}

# --- preflight --------------------------------------------------------------------------------

g() { git -C "$ROOT" "$@"; }

acquire_lock() {
  exec 9>"$STATE/lock"
  flock -n 9 || die 2 "another update or rollback is running (lock $STATE/lock)"
}

systemd_ready() {
  export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
  systemctl --user cat "$UNIT" >/dev/null 2>&1 ||
    die 2 "systemctl --user cannot read $UNIT (run as $RUN_USER with a user session, see README)"
}

load_config() {
  [[ -f $CONF ]] || die 2 "missing $CONF; do P1-P4 first (README \"First run\")"
  local line key value
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%%#*}
    [[ $line == *=* ]] || continue
    key=$(echo "${line%%=*}" | tr -d '[:space:]')
    value=$(echo "${line#*=}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [[ $key =~ ^[a-z_]+$ ]] && printf -v "CFG_$key" '%s' "$value"
  done <"$CONF"
  local required=(origin_url db_backend unit_hash tailnet dev_host journal postgres_stopped_by_unit)
  [[ ${CFG_db_backend:-} == compose ]] && required+=(compose_project compose_files)
  for key in "${required[@]}"; do
    value="CFG_$key"
    [[ -n ${!value:-} ]] || die 2 "$CONF has no $key (README \"First run\")"
  done
  [[ $CFG_db_backend =~ ^(compose|managed)$ ]] || die 2 "db_backend must be compose or managed"
  [[ $CFG_tailnet =~ ^(on|off)$ ]] || die 2 "tailnet must be on or off"
  [[ $CFG_dev_host =~ ^(unset|loopback)$ ]] || die 2 "dev_host must be unset or loopback"
  [[ $CFG_journal =~ ^(unit|field)$ ]] || die 2 "journal must be unit or field"
  [[ $CFG_postgres_stopped_by_unit =~ ^(yes|no)$ ]] || die 2 "postgres_stopped_by_unit must be yes or no"
}

# The unit's ExecStart*/ExecStop* lines and EnvironmentFile= names, hashed. Values of Environment=
# never enter it, so a changed secret does not invalidate P2.
unit_hash() {
  systemctl --user cat "$UNIT" 2>/dev/null |
    grep -E '^[[:space:]]*(ExecStart|ExecStartPre|ExecStartPost|ExecStop|ExecStopPost|EnvironmentFile)=' |
    sed 's/[[:space:]]*$//' | sha256sum | cut -d' ' -f1
}

check_unit_shape() {
  [[ $(unit_hash) == "$CFG_unit_hash" ]] ||
    die 2 "$UNIT changed since P2 (ExecStart/ExecStop/EnvironmentFile); redo P2 with --probe and update unit_hash"
}

compose() {
  local files=() file
  for file in $CFG_compose_files; do files+=(-f "$ROOT/$file"); done
  docker compose --env-file "$ROOT/.env" -p "$CFG_compose_project" "${files[@]}" "$@"
}

pg_container_id() {
  if [[ $CFG_db_backend == compose ]]; then
    compose ps -a -q postgres 2>/dev/null | sed -n 1p
  else
    docker inspect -f '{{.Id}}' rakazo-dev-postgres 2>/dev/null
  fi
}
pg_running() { [[ $(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null) == true ]]; }

# Starts the same Postgres container if it is stopped; never creates one (no `docker run`).
pg_ensure_up() {
  local id=$1
  [[ -n $id ]] || return 1
  pg_running "$id" && return 0
  note "starting the stopped Postgres container"
  if [[ $CFG_db_backend == compose ]]; then
    compose up -d --wait postgres >>"$RUN_LOG" 2>&1 || return 1
  else
    docker start rakazo-dev-postgres >>"$RUN_LOG" 2>&1 || return 1
  fi
  [[ $(pg_container_id) == "$id" ]] && pg_running "$id"
}

# Runs an sh script inside the Postgres container with the database name as $1 (further arguments
# as $2...). Credentials come from the container's own environment (POSTGRES_USER), never from the
# host.
pg_sh() {
  local script=$1
  shift
  if [[ $CFG_db_backend == compose ]]; then
    compose exec -T postgres sh -c "$script" sh "$DBNAME" "$@"
  else
    docker exec -i rakazo-dev-postgres sh -c "$script" sh "$DBNAME" "$@"
  fi
}
PSQL='exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -f -'
psql_in() { pg_sh "$PSQL"; }

# Section 4.1: env-probe.mjs confirms the configured backend, ports, hosts and Serve settings.
check_settings() {
  local expect=() out code=0
  if [[ $CFG_db_backend == compose ]]; then
    local published
    published=$(compose port postgres 5432 2>/dev/null | sed -n 1p) ||
      die 2 "Compose postgres is not running or publishes no port (project from the config)"
    [[ ${published%:*} =~ ^(127\.[0-9.]+|\[::1\])$ ]] || die 2 "Compose postgres is not published on loopback"
    expect=(--expect-port "${published##*:}")
  fi
  DBNAME_FILE=$(mktemp "$STATE/.dbname-XXXXXX")
  out=$(node "$SCRIPT_DIR/env-probe.mjs" --root "$ROOT" "${expect[@]}" --db-name-file "$DBNAME_FILE" \
    --check --backend "$CFG_db_backend" --tailnet "$CFG_tailnet" --dev-host "$CFG_dev_host") || code=$?
  DBNAME=$(<"$DBNAME_FILE")
  rm -f "$DBNAME_FILE"
  DBNAME_FILE=""
  note "settings: $out"
  if ((code != 0)); then
    say "$out" | grep '^refused:' || true
    die 2 "the settings do not match the config (above); nothing was changed"
  fi
  [[ $CFG_db_backend == managed ]] && DBNAME=rakazo
  if [[ $CFG_db_backend == compose ]]; then
    # shellcheck disable=SC2016
    pg_sh 'test "$POSTGRES_DB" = "$1"' </dev/null ||
      die 2 "DATABASE_URL names another database than the Compose postgres service's POSTGRES_DB"
  fi
  sum "backend    $CFG_db_backend postgres (matches DATABASE_URL host/port/db) ✓"
}

check_git_position() {
  local branch
  branch=$(g symbolic-ref -q --short HEAD || true)
  DETACHED=0
  if [[ -z $branch ]]; then
    g merge-base --is-ancestor main HEAD 2>/dev/null ||
      die 2 "HEAD is detached at a commit main does not lead to; ask Nat (README \"Recovery\")"
    DETACHED=1
    say "⚠ HEAD is detached; the run reattaches main after the stop."
  elif [[ $branch != main ]]; then
    die 2 "the checkout is on branch $branch, not main; ask Nat (README \"Recovery\")"
  fi
  local origin
  origin=$(g remote get-url origin 2>/dev/null || true)
  [[ $origin == "$CFG_origin_url" ]] || die 2 "origin is not the URL recorded in P1 (origin_url)"
}

check_clean_tree() {
  [[ -z $(g status --porcelain --untracked-files=no) ]] ||
    die 2 "tracked files are changed in the checkout; ask Nat (README \"Recovery\"), never clean it while the unit runs"
}

check_disk() {
  local avail
  avail=$(df -Pk "$ROOT" | awk 'NR==2 {print $4}')
  ((avail >= 2 * 1024 * 1024)) || die 2 "less than 2 GiB free on the checkout's disk"
  ((avail >= 5 * 1024 * 1024)) || say "⚠ less than 5 GiB free on the checkout's disk"
}

# --- processes and ports ----------------------------------------------------------------------

pid_in_unit() { grep -q "/$UNIT" "$PROC/$1/cgroup" 2>/dev/null; }
comm_of() { cat "$PROC/$1/comm" 2>/dev/null || echo '?'; }
# argv[0] of a process, from /proc/<pid>/cmdline (NUL-separated); empty when unreadable.
argv0_of() { { tr '\0' '\n' <"$PROC/$1/cmdline" | sed -n 1p; } 2>/dev/null || true; }
# 0 when the process is a Node.js runtime. Not by comm: Node names its main thread, so a live
# node process has comm "MainThread" (T6). argv[0] is the node binary (node, node22, node.exe, or
# a path to one, as process.execPath when dev-watch.mjs spawns tsx); the pnpm and sh wrappers
# that share apps/worker as cwd are not node by this test.
is_node_proc() {
  local base exe
  base=$(argv0_of "$1")
  base=${base##*/}
  [[ $base =~ ^node[0-9.]*(\.exe)?$ ]] && return 0
  exe=$(readlink "$PROC/$1/exe" 2>/dev/null) || return 1
  exe=${exe% (deleted)}
  [[ ${exe##*/} =~ ^node[0-9.]*(\.exe)?$ ]]
}
# What the port listings print as a process's command: argv[0]'s basename, else comm.
proc_name() {
  local base
  base=$(argv0_of "$1")
  base=${base##*/}
  if [[ -n $base ]]; then echo "$base"; else comm_of "$1"; fi
}

# "port pid address" for every listener on our ports that can collide with the stack; pid is -
# when ss cannot see it. dev.mjs's portFree() binds only 127.0.0.1, so only loopback
# (127.0.0.0/8, [::1], [::ffff:127.x]) and wildcard (0.0.0.0, *, [::], [::ffff:0.0.0.0])
# listeners count, with or without a %iface suffix. Listeners on other specific addresses are
# dropped: Tailscale Serve (tailscaled, a system service whose pid ss cannot show us) listens on
# the tailnet addresses (100.x, [fd7a:...]) on our ports, and LAN addresses cannot collide either.
listeners() {
  ss -ltnpH 2>/dev/null | awk -v ports=" ${PORTS[*]} " '{
    local = $4; n = split(local, parts, ":"); port = parts[n]
    addr = substr(local, 1, length(local) - length(port) - 1)
    if (index(ports, " " port " ") == 0) next
    host = addr; sub(/%[^%]*$/, "", host)
    if (host !~ /^(127\.[0-9.]+|\[::1\]|::1|\[::ffff:127\.[0-9.]+\]|0\.0\.0\.0|\*|\[::\]|::|\[::ffff:0\.0\.0\.0\])$/) next
    found = 0; rest = $0
    while (match(rest, /pid=[0-9]+/)) {
      print port, substr(rest, RSTART + 4, RLENGTH - 4), addr; found = 1
      rest = substr(rest, RSTART + RLENGTH)
    }
    if (!found) print port, "-", addr
  }' | sort -u
}

foreign_listeners() {
  local port pid addr
  while read -r port pid addr; do
    [[ -n $port ]] || continue
    if [[ $pid == - ]] || ! pid_in_unit "$pid"; then echo "$port $pid $(proc_name "$pid")"; fi
  done < <(listeners)
}

check_ports_ours() {
  local foreign
  foreign=$(foreign_listeners)
  if [[ -n $foreign ]]; then
    say "$foreign" | sed 's/^/  port pid command: /'
    die 2 "a process outside $UNIT listens on ${PORTS[*]} (above); stop it first"
  fi
}

# Waits for the ports to be free after a stop; kills only inside the unit (exit 6 otherwise).
wait_ports_free() {
  local waited=0
  while [[ -n $(listeners) ]] && ((waited < PORT_WAIT)); do sleep 1; waited=$((waited + 1)); done
  [[ -z $(listeners) ]] && return 0
  if [[ -n $(listeners | while read -r _ pid _; do [[ $pid != - ]] && pid_in_unit "$pid" && echo x; done) ]]; then
    say "ports still held by $UNIT's own processes; systemctl --user kill --signal=SIGKILL $UNIT"
    # With KillMode=mixed this exits non-zero ("Failed to send signal SIGKILL to auxiliary
    # processes: Invalid argument") although the unit's processes die (T5): the ports decide.
    systemctl --user kill --signal=SIGKILL "$UNIT" >>"$RUN_LOG" 2>&1 ||
      note "systemctl --user kill exited non-zero (expected with KillMode=mixed); checking the ports"
    waited=0
    while [[ -n $(listeners) ]] && ((waited < 10)); do sleep 1; waited=$((waited + 1)); done
  fi
  [[ -z $(listeners) ]] && return 0
  say "still listening after the stop:"
  listeners | while read -r port pid _; do say "  port $port pid $pid command $(proc_name "$pid")"; done
  return 1
}

# Immediately before a start: the stop's check (wait_ports_free) was minutes ago, and a process
# that bound a port since then would make dev.mjs silently move all three ports (T5).
ports_free_for_start() {
  [[ -z $(listeners) ]] && return 0
  say "a port was taken after the stop, before the start:"
  listeners | while read -r port pid _; do say "  port $port pid $pid command $(proc_name "$pid")"; done
  return 1
}

die_port_taken() {
  DOWN_REASON="a port was taken after the stop: stop that process (above), then systemctl --user start $UNIT"
  die 6 "a port was taken after the stop; not started"
}

stop_unit() {
  step "stop"
  systemctl --user stop "$UNIT" || true
  STOPPED=1
  if ! wait_ports_free; then
    DOWN_REASON="a port is still held after the stop: stop that process (above), then systemctl --user start $UNIT"
    die 6 "port still held after the stop"
  fi
}

ensure_postgres() {
  step "postgres"
  local id
  id=$(pg_container_id)
  if [[ -z $id || $id != "$PG_ID" ]]; then die 4 "the Postgres container changed or is missing after the stop"; fi
  if ! pg_running "$id" && [[ $CFG_postgres_stopped_by_unit != yes ]]; then
    die 4 "Postgres stopped with the unit, but P2 recorded that the unit does not stop it; redo P2"
  fi
  pg_ensure_up "$id" || die 4 "the Postgres container is not running and could not be started"
}

# --- database ---------------------------------------------------------------------------------

# Reads which deferred migrations were seen and which migrations are applied (read-only). Sets
# DB_FRESH (no _prisma_migrations), DB_SEEN and DB_APPLIED (arrays of names), DB_APPLIED_COUNT.
db_status() {
  local tables out
  tables=$(printf '%s\n' "BEGIN; SET TRANSACTION READ ONLY;" \
    "SELECT (to_regclass('_deferred_migrations') IS NOT NULL)::text || ' ' || (to_regclass('_prisma_migrations') IS NOT NULL)::text;" \
    "COMMIT;" | psql_in 2>>"$RUN_LOG") || return 1
  DB_SEEN=()
  DB_APPLIED=()
  DB_APPLIED_COUNT=0
  DB_FRESH=0
  local deferred=${tables%% *} prisma=${tables##* }
  if [[ $prisma != true ]]; then DB_FRESH=1; return 0; fi
  local sql=("BEGIN; SET TRANSACTION READ ONLY;"
    "SELECT 'applied ' || migration_name FROM \"_prisma_migrations\" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;")
  [[ $deferred == true ]] && sql+=("SELECT 'seen ' || name FROM \"_deferred_migrations\";")
  sql+=("COMMIT;")
  out=$(printf '%s\n' "${sql[@]}" | psql_in 2>>"$RUN_LOG") || return 1
  local kind name
  while read -r kind name; do
    case $kind in
      applied) DB_APPLIED+=("$name") ;;
      seen) DB_SEEN+=("$name") ;;
    esac
  done <<<"$out"
  DB_APPLIED_COUNT=${#DB_APPLIED[@]}
}

in_list() { # needle list...
  local needle=$1 item
  shift
  for item in "$@"; do [[ $item == "$needle" ]] && return 0; done
  return 1
}

# Migration folder names in a commit, and those whose migration.sql starts with `-- deferred`.
migrations_at() { g ls-tree --name-only "$1:$MIGRATIONS_DIR" 2>/dev/null || true; }
deferred_at() {
  local name
  for name in $(migrations_at "$1"); do
    [[ $(g show "$1:$MIGRATIONS_DIR/$name/migration.sql" 2>/dev/null | sed -n 1p) == "$DEFERRED_MARKER"* ]] && echo "$name"
  done
  return 0
}

# Seen but not applied deferred migrations that are folders in <commit>: what a start applies.
due_at() {
  local commit=$1 name folders
  folders=$(migrations_at "$commit")
  for name in "${DB_SEEN[@]}"; do
    in_list "$name" "${DB_APPLIED[@]}" && continue
    grep -qxF -- "$name" <<<"$folders" && echo "$name"
  done
  return 0
}

newest_dump() {
  # shellcheck disable=SC2012
  ls -1t "$BACKUPS"/rakazo-*.dump "$BACKUPS"/bootstrap-*.dump 2>/dev/null | sed -n 1p || true
}

# The list is read in full before grep looks at it: `pg_restore --list | grep -q` under pipefail
# fails when grep exits at the match and the next write gets SIGPIPE (GNU grep also stops early when
# its output is /dev/null).
verify_dump() { # file -> 0 when pg_restore --list reads it and it holds _prisma_migrations data
  [[ -s $1 ]] || return 1
  local list
  # shellcheck disable=SC2016
  list=$(pg_sh 'exec pg_restore --list' <"$1" 2>>"$RUN_LOG") || return 1
  grep -q 'TABLE DATA .*_prisma_migrations' <<<"$list"
}

# Review note: the VM held a deferred migration from 3 Dec 2026 before this script existed, so any
# start applies it. The first run therefore needs a dump Nat took by hand (README "First run").
check_bootstrap_dump() {
  # shellcheck disable=SC2012
  [[ -n $(ls -1 "$BACKUPS"/rakazo-*.dump 2>/dev/null | sed -n 1p || true) ]] && return 0
  local dump
  # shellcheck disable=SC2012
  dump=$(ls -1t "$BACKUPS"/bootstrap-*.dump 2>/dev/null | sed -n 1p || true)
  [[ -n $dump ]] || die 2 "first run: take the one-time manual dump first (README \"First run\"); no dump in $BACKUPS"
  verify_dump "$dump" || die 2 "first run: the manual dump $(basename "$dump") is empty or unreadable; take it again (README \"First run\")"
  say "first run: manual dump $(basename "$dump") found and readable ✓"
}

META_SQL_COMMON=(
  "SELECT 'extension ' || extname || ' ' || extversion FROM pg_extension ORDER BY 1;"
  "SELECT 'schema ' || nspname || ' ' || pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY 1;"
  "SELECT 'owner ' || c.relkind::text || ' ' || n.nspname || '.' || c.relname || ' ' || pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','S','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' ORDER BY 1;"
  "SELECT 'grant ' || table_schema || '.' || table_name || ' ' || privilege_type FROM information_schema.role_table_grants WHERE grantee = 'rakazo_app' ORDER BY 1;"
  "SELECT 'seqgrant ' || n.nspname || '.' || c.relname || ' ' || a.privilege_type FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a WHERE c.relkind = 'S' AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'rakazo_app') ORDER BY 1;"
  "SELECT 'defacl ' || pg_get_userbyid(d.defaclrole) || ' ' || coalesce(n.nspname, '-') || ' ' || d.defaclobjtype::text || ' ' || a.privilege_type FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'rakazo_app') ORDER BY 1;"
  # A restore without --create carries neither; rollback-vm.sh --restore-db re-applies them.
  "SELECT 'dbsetting ' || encode(convert_to(s, 'UTF8'), 'hex') FROM pg_db_role_setting r, unnest(r.setconfig) s WHERE r.setrole = 0 AND r.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1;"
  "SELECT 'dbcomment ' || encode(convert_to(d, 'UTF8'), 'hex') FROM shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()), 'pg_database') d WHERE d IS NOT NULL;"
)

# The .meta snapshot query: <with the _prisma_migrations count> <with _deferred_migrations names>.
# rollback-vm.sh --restore-db runs the same query on the restored database and compares.
meta_sql() {
  printf '%s\n' "BEGIN; SET TRANSACTION READ ONLY;"
  if (($1)); then printf '%s\n' "SELECT 'prisma_migrations ' || count(*) FROM \"_prisma_migrations\";"; fi
  if (($2)); then printf '%s\n' "SELECT 'deferred ' || name FROM \"_deferred_migrations\" ORDER BY 1;"; fi
  printf '%s\n' "${META_SQL_COMMON[@]}" "COMMIT;"
}

# Section 4.2. Sets BACKUP_PATH. Exit 4 on any failure, partial files removed. Only the default
# rakazo-<stamp>-<OLD>.dump names are pruned; rollback-vm.sh passes its own name and label.
backup_db() { # [name] [summary label]
  step "backup"
  umask 077
  mkdir -p "$BACKUPS"
  chmod 0700 "$BACKUPS"
  local name=${1:-rakazo-$RUN_STAMP-$(g rev-parse --short=9 "$OLD")} label=${2:-backup}
  [[ -e $BACKUPS/$name.dump ]] && name="$name-$$"
  local partial="$BACKUPS/.$name.dump.partial" meta_partial="$BACKUPS/.$name.meta.partial"
  # shellcheck disable=SC2016
  if ! pg_sh 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$1"' </dev/null >"$partial" 2>>"$RUN_LOG"; then
    rm -f "$partial"
    die 4 "pg_dump failed (run log has its error)"
  fi
  if ! verify_dump "$partial"; then
    rm -f "$partial"
    die 4 "the dump is empty or pg_restore --list cannot read it"
  fi
  if ! meta_sql $((!DB_FRESH)) $((${#DB_SEEN[@]} > 0)) | psql_in >"$meta_partial" 2>>"$RUN_LOG"; then
    rm -f "$partial" "$meta_partial"
    die 4 "could not record the catalog snapshot (.meta)"
  fi
  mv -f "$meta_partial" "$BACKUPS/$name.meta"
  mv -f "$partial" "$BACKUPS/$name.dump"
  BACKUP_PATH="$BACKUPS/$name.dump"
  DUMP_TAKEN=1
  local size entries
  size=$(du -k "$BACKUP_PATH" | cut -f1)
  # shellcheck disable=SC2016
  entries=$(pg_sh 'exec pg_restore --list' <"$BACKUP_PATH" 2>/dev/null | grep -cv '^;' || true)
  sum "$(printf '%-10s' "$label") $BACKUP_PATH  (${size} KiB, $entries TOC entries)"
  [[ -n ${1:-} ]] || prune_backups
}

prune_backups() {
  # shellcheck disable=SC2012
  ls -1t "$BACKUPS"/rakazo-*.dump 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r old; do
    [[ $old == "$BACKUP_PATH" ]] && continue
    rm -f -- "$old" "${old%.dump}.meta"
  done
}

# --- tree and dependencies --------------------------------------------------------------------

run_logged() { # label timeout cmd... ; output to the run log, tail on failure
  local label=$1 limit=$2 start code=0
  shift 2
  start=$(wc -l <"$RUN_LOG")
  note "\$ $*"
  (cd "$ROOT" && timeout "$limit" "$@") >>"$RUN_LOG" 2>&1 9>&- &
  CHILD=$!
  wait "$CHILD" || code=$?
  CHILD=""
  if ((code != 0)); then
    say "$label failed (exit $code); last 40 lines:"
    tail -n +$((start + 1)) "$RUN_LOG" | tail -n 40 | cut200
  fi
  return "$code"
}

install_and_generate() { # retries -> 0, or 1 when install or generate failed
  local tries=$1 attempt
  for attempt in $(seq 0 "$tries"); do
    ((attempt > 0)) && { say "retrying pnpm install in ${RETRY_DELAY}s"; sleep "$RETRY_DELAY"; }
    run_logged "pnpm install" 1800 pnpm install --frozen-lockfile && break
    ((attempt == tries)) && return 1
  done
  for attempt in $(seq 0 "$tries"); do
    ((attempt > 0)) && { say "retrying pnpm db:generate in ${RETRY_DELAY}s"; sleep "$RETRY_DELAY"; }
    run_logged "pnpm db:generate" 600 pnpm db:generate && return 0
  done
  return 1
}

# Step 8: a lifecycle script or generator that wrote into the tree is undone, so the tree equals
# the reviewed commit and the next preflight passes.
restore_tracked_changes() {
  local changed=()
  mapfile -d '' -t changed < <(g diff -z --no-renames --name-only HEAD --)
  ((${#changed[@]})) || return 0
  g --literal-pathspecs restore --source=HEAD --staged --worktree -- "${changed[@]}"
  local list
  list=$(join_by , "${changed[@]}")
  note "install changed tracked files: $list (restored)"
  sum "⚠ install changed tracked files: $list (restored)"
}

clear_vite_cache() { # reason
  rm -rf -- "$ROOT/apps/web/node_modules/.vite" "$ROOT/node_modules/.vite"
  sum "vite cache cleared ($1)"
  note "vite cache cleared ($1)"
}

# Moves main to <commit> with the unit stopped. Reattaches a hand-detached HEAD first.
reset_main_to() {
  if [[ -z $(g symbolic-ref -q HEAD || true) ]]; then g switch -q main >>"$RUN_LOG" 2>&1 || return 1; fi
  g reset -q --keep "$1" >>"$RUN_LOG" 2>&1
}

# --- start and smoke --------------------------------------------------------------------------

journal() {
  if [[ $CFG_journal == unit ]]; then
    journalctl --user -u "$UNIT" "$@"
  else
    journalctl --user "_SYSTEMD_USER_UNIT=$UNIT" "$@"
  fi
}
journal_since_start() {
  if [[ -n ${T0_CURSOR:-} ]]; then journal --after-cursor="$T0_CURSOR" -o cat 2>/dev/null
  else journal --since="@$((T0_MS / 1000))" -o cat 2>/dev/null; fi
}

# Returns 1 without starting when a port is held (ports_free_for_start printed the holder).
start_unit() {
  ports_free_for_start || return 1
  guard_restart
  T0_CURSOR=$(journalctl --user -n1 --show-cursor -o cat 2>/dev/null | sed -n 's/^-- cursor: //p' | tail -n1)
  T0_MS=$(date +%s%3N)
  STARTS=$((STARTS + 1))
  note "start $STARTS: systemctl --user restart $UNIT"
  STARTED=1
  systemctl --user restart "$UNIT"
  START_NRESTARTS=$(unit_prop NRestarts || true)
}

unit_state() { systemctl --user is-active "$UNIT" 2>/dev/null || true; }
unit_down() { [[ $(unit_state) =~ ^(failed|inactive)$ ]]; }
unit_prop() { systemctl --user show -p "$1" "$UNIT" 2>/dev/null | sed -n "s/^$1=//p" | sed -n 1p; }

# Section 7.1 allows at most one start on NEW, and every start is a migration run. With the unit's
# Restart=on-failure, a crash after the script's start is followed by systemd's own start
# RestartSec later, and the unit loops in 'activating' without ever reaching failed (T5). The
# script's start therefore runs with a runtime drop-in setting Restart=no, removed again in finish;
# unit_restarted below is the second line of defence if the drop-in could not be loaded.
restart_guard_file() { echo "${XDG_RUNTIME_DIR:?}/systemd/user/$UNIT.d/$RESTART_GUARD_NAME"; }
guard_restart() {
  ((RESTART_GUARD)) && return 0
  local file
  file=$(restart_guard_file)
  RESTART_GUARD=1
  if mkdir -p "$(dirname "$file")" &&
    printf '%s\n' "# rakazo-update: no automatic restart after the script's start; removed when it exits" \
      "[Service]" "Restart=no" >"$file" &&
    systemctl --user daemon-reload >>"$RUN_LOG" 2>&1; then
    note "restart guard: $file (Restart=no)"
    return 0
  fi
  rm -f "$file"
  RESTART_GUARD=2 # tried once; nothing to undo
  say "⚠ could not load the Restart=no drop-in; a restart by systemd after the start stops the unit instead"
  sum "⚠ restart guard not loaded; relying on the NRestarts/auto-restart check"
}
unguard_restart() {
  ((RESTART_GUARD == 1)) || return 0
  rm -f "$(restart_guard_file)"
  rmdir "$(dirname "$(restart_guard_file)")" 2>/dev/null
  systemctl --user daemon-reload >>"$RUN_LOG" 2>&1 ||
    say "⚠ systemctl --user daemon-reload failed; run it by hand so $UNIT's own Restart= applies again"
  RESTART_GUARD=0
}

# True when systemd restarted the unit after the script's start, or is about to (auto-restart).
unit_restarted() {
  local props sub count
  props=$(systemctl --user show -p SubState -p NRestarts "$UNIT" 2>/dev/null || true)
  sub=$(sed -n 's/^SubState=//p' <<<"$props")
  count=$(sed -n 's/^NRestarts=//p' <<<"$props")
  [[ $sub == auto-restart* ]] && return 0
  [[ $count =~ ^[0-9]+$ && ${START_NRESTARTS:-} =~ ^[0-9]+$ ]] && ((count > START_NRESTARTS))
}

# "port pid" for every listener whose pid is in the unit, on any port.
unit_listeners() {
  ss -ltnpH 2>/dev/null | awk '{
    n = split($4, parts, ":"); port = parts[n]; rest = $0
    while (match(rest, /pid=[0-9]+/)) {
      print port, substr(rest, RSTART + 4, RLENGTH - 4)
      rest = substr(rest, RSTART + RLENGTH)
    }
  }' | sort -u | while read -r port pid; do pid_in_unit "$pid" && echo "$port $pid"; done
}

# True when dev.mjs moved off the default ports: its "Open <url>" line names another web port, or
# the unit listens in another of choosePorts()'s blocks while a default port has no listener of
# its own. Sets MOVED_TO.
ports_moved() {
  local web port base own missing=0 shifted=()
  web=$(journal_since_start | sed -nE 's#.*\[dev\] Open https?://[^ ]*:([0-9]+).*#\1#p' | tail -n1)
  if [[ -n $web && $web != "${PORTS[0]}" ]]; then
    MOVED_TO="web port $web (dev.mjs's journal line)"
    return 0
  fi
  own=$(unit_listeners | cut -d' ' -f1 | sort -un)
  for base in "${PORTS[@]}"; do
    grep -qxF -- "$base" <<<"$own" || missing=1
    for port in $own; do
      if ((port > base && (port - base) % PORT_STEP == 0 && port < base + PORT_BLOCKS * PORT_STEP)); then
        shifted+=("$port")
      fi
    done
  done
  ((missing && ${#shifted[@]})) || return 1
  MOVED_TO="port(s) $(join_by , "${shifted[@]}") (the unit's listeners)"
}

# The fast paths of the smoke test. Returns 0 while the start looks sane; otherwise stops the unit
# at once and sets GUARD_CODE and GUARD_LABEL: 8 when systemd restarted it (a second migration
# run), 6 when dev.mjs moved to other ports because a default one was taken. GUARD_REASON is the
# RAKAZO IS DOWN text for the caller.
start_went_wrong() {
  if unit_restarted; then
    systemctl --user stop "$UNIT" >>"$RUN_LOG" 2>&1 || true
    GUARD_CODE=8
    GUARD_LABEL="systemd restarted the unit after the start (Restart=); stopped it"
    GUARD_REASON="the unit crashed after the start and systemd restarted it; it is stopped now so no further start runs migrations. See the journal lines above; roll back with scripts/self-host/rollback-vm.sh or ask Nat"
    return 0
  fi
  if ports_moved; then
    local holders
    holders=$(foreign_listeners | awk '{printf "%s%s (pid %s %s)", (n++ ? ", " : ""), $1, $2, $3}')
    systemctl --user stop "$UNIT" >>"$RUN_LOG" 2>&1 || true
    GUARD_CODE=6
    GUARD_LABEL="dev.mjs moved to $MOVED_TO; stopped the unit"
    collect_held
    GUARD_REASON="a port was taken after the stop (${holders:-holder not visible}), so dev.mjs moved to other ports; the unit is stopped. Stop that process, then systemctl --user start $UNIT"
    if ((${#HELD_NOW[@]})); then
      GUARD_REASON+=" (that start applies the held-back migration(s) $(join_by , "${HELD_NOW[@]}"), ending the code-only rollback window; ask Nat, or run scripts/self-host/rollback-vm.sh instead)"
    fi
    return 0
  fi
  return 1
}

# Serve, reduced to "<https port> <path> <loopback target>" lines without host names.
serve_reading() {
  command -v tailscale >/dev/null 2>&1 || { echo unavailable; return 0; }
  local json
  json=$(tailscale serve status --json 2>/dev/null) || { echo unreadable; return 0; }
  node -e '
    const s = JSON.parse(process.argv[1] || "{}"); const out = [];
    for (const [key, site] of Object.entries(s.Web ?? {}))
      for (const [p, h] of Object.entries(site.Handlers ?? {}))
        out.push(`${key.split(":").pop()} ${p} ${h.Proxy ?? (h.Path ? "path" : h.Text ? "text" : "?")}`);
    for (const [port, t] of Object.entries(s.TCP ?? {}))
      out.push(`${port} tcp ${t.TCPForward ?? (t.HTTPS ? "https" : "?")}`);
    console.log(out.sort().join("\n") || "empty");' "$json" 2>/dev/null || echo unreadable
}

# Before the stop. When the unit is active, the smoke test compares Serve with this reading as it
# is. When it is not (down-since after exit 6/8/9/10, or stopped by hand), the reading is Serve
# while down: with RAKAZO_DEV_TAILNET=1, dev.mjs turned its web port off at its last exit, and the
# start turns it on again. Then the expectation is what the unit sets (section 6): the web port
# proxied to http://127.0.0.1:<web port>, everything else as read.
record_serve_before() {
  SERVE_BEFORE=$(serve_reading)
  if [[ $(unit_state) == active ]]; then
    WAS_ACTIVE=1
    SERVE_MODE=same
  elif [[ $CFG_tailnet == on && ! $SERVE_BEFORE =~ ^(unavailable|unreadable)$ ]]; then
    SERVE_MODE=unit-sets
  else
    SERVE_MODE=same
  fi
  note "serve before the stop ($SERVE_MODE): $SERVE_BEFORE"
}

# 0 when the reading after the start is what record_serve_before expects.
serve_as_expected() {
  local after=$1 web=${PORTS[0]}
  [[ $SERVE_MODE == unit-sets ]] || { [[ $after == "$SERVE_BEFORE" ]]; return; }
  # Every other HTTPS port and target as before the stop.
  [[ $(grep -v "^$web " <<<"$SERVE_BEFORE" | grep -vx empty) == $(grep -v "^$web " <<<"$after" | grep -vx empty) ]] ||
    return 1
  # The web port: the loopback proxy dev.mjs's `tailscale serve --bg --https=<port>` sets, and no
  # other handler (its TCP entry marks HTTPS).
  grep -qx "$web / http://127.0.0.1:$web" <<<"$after" || return 1
  ! grep "^$web " <<<"$after" | grep -vqx -e "$web / http://127.0.0.1:$web" -e "$web tcp https"
}

proc_start_ms() {
  local stat btime clk
  stat=$(cat "$PROC/$1/stat" 2>/dev/null) || return 1
  stat=${stat##*) }
  # shellcheck disable=SC2086
  set -- $stat
  btime=$(awk '/^btime/ {print $2}' "$PROC/stat")
  clk=$(getconf CLK_TCK)
  echo $((btime * 1000 + ${20} * 1000 / clk))
}

# "<in-unit yes|no> <pid> <start ms>" for node processes whose cwd is a checkout's apps/worker.
# Node is told by argv[0] (is_node_proc), not comm, which is "MainThread" on a live VM (T6). The
# cwd test comes first, so cmdline is read only for the few processes in an apps/worker. The sh
# and pnpm wrappers in apps/worker are left out: the smoke test wants a node process that started
# after the start, and a wrapper alone does not show the worker runs.
worker_processes() {
  local dir pid cwd root_worker="$ROOT/apps/worker"
  for dir in "$PROC"/[0-9]*; do
    pid=${dir##*/}
    cwd=$(readlink -f "$dir/cwd" 2>/dev/null) || continue
    [[ $cwd == */apps/worker ]] || continue
    is_node_proc "$pid" || continue
    if [[ $cwd == "$root_worker" ]] && pid_in_unit "$pid"; then
      echo "yes $pid $(proc_start_ms "$pid" || echo 0)"
    else
      echo "no $pid 0"
    fi
  done
}

heartbeat_ms() {
  [[ -f $HEARTBEAT_FILE ]] || { echo 0; return; }
  [[ $(stat -c %U "$HEARTBEAT_FILE") == "$RUN_USER" ]] || { echo 0; return; }
  node -e 'try { const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).heartbeat; console.log(Number.isFinite(h) ? h : 0) } catch { console.log(0) }' "$HEARTBEAT_FILE"
}

curl_ok() { curl -fsS --max-time 5 -o /dev/null "$1" 2>/dev/null; }

# Section 9. Returns 0, 7 (unit up, a check failed) or 8 (unit down). Sets SMOKE_RETRYABLE when
# only the module graph or journal check failed, and HELD_NOW to names the start held back.
smoke() {
  step "smoke"
  local deadline=$(($(date +%s) + SMOKE_TIMEOUT)) checks=() state
  SMOKE_RETRYABLE=0
  HELD_NOW=()
  remaining() { echo $((deadline - $(date +%s))); }
  fail() { # code label
    SMOKE_FAILED=$2
    sum "checks     ${checks[*]} $2 ✗"
    return "$1"
  }
  down_or() {
    if start_went_wrong; then fail "$GUARD_CODE" "$GUARD_LABEL"
    elif unit_down; then fail 8 "$1 (unit $(unit_state))"
    else fail 7 "$1"; fi
  }
  # In every wait below: a restart by systemd or a move off the default ports ends the test at once.
  wrong() { start_went_wrong || return 1; fail "$GUARD_CODE" "$GUARD_LABEL" || true; }

  while :; do
    wrong && return "$GUARD_CODE"
    state=$(unit_state)
    [[ $state == active ]] && break
    [[ $state =~ ^(failed|inactive)$ ]] && { fail 8 "unit $state"; return; }
    (($(remaining) > 0)) || { fail 8 "unit not active ($state)"; return; }
    sleep "$POLL"
  done
  checks+=("unit active ✓")

  until curl_ok http://127.0.0.1:3100/health; do
    wrong && return "$GUARD_CODE"
    unit_down && { fail 8 "unit $(unit_state) before api /health"; return; }
    (($(remaining) > 0)) || { down_or "api /health"; return; }
    sleep "$POLL"
  done
  checks+=("api /health ✓")
  curl_ok http://127.0.0.1:3100/ready || { down_or "api /ready"; return; }
  checks+=("/ready ✓")

  until curl_ok http://127.0.0.1:7091/health; do
    wrong && return "$GUARD_CODE"
    (($(remaining) > 0)) || { down_or "supervisor /health"; return; }
    sleep "$POLL"
  done
  checks+=("supervisor /health ✓")

  local workers strong=0 others=0 where pid started
  while :; do
    workers=$(worker_processes)
    strong=0
    others=0
    while read -r where pid started; do
      [[ -n ${where:-} ]] || continue
      if [[ $where == yes ]] && ((started >= T0_MS - 1000)); then strong=1; fi
      [[ $where == no ]] && others=$((others + 1))
    done <<<"$workers"
    ((strong)) && break
    wrong && return "$GUARD_CODE"
    (($(remaining) > 0)) || { down_or "worker process (cwd apps/worker in $UNIT)"; return; }
    sleep "$POLL"
  done
  if ((others)); then
    checks+=("worker process ✓ heartbeat ⚠ not conclusive (another worker on this VM)")
  else
    until (($(heartbeat_ms) > T0_MS)); do
      wrong && return "$GUARD_CODE"
      (($(remaining) > 0)) || { down_or "worker heartbeat"; return; }
      sleep "$POLL"
    done
    checks+=("worker process ✓ heartbeat ✓")
  fi

  local port listener_port listener_pid addr seen bad
  for port in "${PORTS[@]}"; do
    seen=0
    bad=0
    while read -r listener_port listener_pid addr; do
      [[ $listener_port == "$port" ]] || continue
      seen=1
      if [[ $listener_pid == - ]] || ! pid_in_unit "$listener_pid" ||
        ! [[ $addr =~ ^(127\.[0-9.]+|\[::1\]|\[::ffff:127\.[0-9.]+\])(%[a-z0-9]+)?$ ]]; then
        bad=1
      fi
    done < <(listeners)
    ((seen && !bad)) || { down_or "port $port (loopback listener in $UNIT)"; return; }
  done
  checks+=("ports in unit ✓")

  local body
  body=$(curl -fsS --max-time 10 "$WEB_BASE/" 2>/dev/null || true)
  [[ $body == *'<script type="module"'* ]] || { down_or "web /"; return; }
  checks+=("web / ✓")

  local smoke_out smoke_code=0 left
  left=$(remaining)
  ((left > 10)) || left=10
  smoke_out=$(node "$SCRIPT_DIR/smoke-dev.mjs" --root "$ROOT" --base "$WEB_BASE" --timeout "$left" \
    --request-log "$STATE/$RUN_ID.smoke-requests.log" 2>&1) || smoke_code=$?
  note "$smoke_out"
  if ((smoke_code != 0)); then
    head -n 20 <<<"$smoke_out" | cut200
    wrong && return "$GUARD_CODE"
    unit_down && { fail 8 "module graph (unit $(unit_state))"; return; }
    SMOKE_RETRYABLE=1
    collect_held
    fail 7 "module graph"
    return
  fi
  checks+=("module graph ✓ ($(grep -o '[0-9]* modules' <<<"$smoke_out" | sed -n 1p))")

  local errors count
  errors=$(journal_since_start | grep -E 'Failed to resolve import|Pre-transform error|Internal server error|ERR_MODULE_NOT_FOUND|Cannot find module' || true)
  count=$(printf '%s' "$errors" | grep -c . || true)
  collect_held
  if ((count > 0)); then
    say "journal: $count resolve errors since the start:"
    head -n 5 <<<"$errors" | cut200
    SMOKE_RETRYABLE=1
    down_or "journal: $count resolve errors"
    return
  fi
  checks+=("journal: 0 resolve errors ✓")

  SERVE_AFTER=$(serve_reading)
  if ! serve_as_expected "$SERVE_AFTER"; then
    note "serve before ($SERVE_MODE): $SERVE_BEFORE / after: $SERVE_AFTER"
    if [[ $SERVE_MODE == same ]]; then down_or "serve differs from before the stop"
    else down_or "serve is not what the unit sets (${PORTS[0]} to http://127.0.0.1:${PORTS[0]}; the unit was down before the stop)"; fi
    return
  fi
  if [[ $SERVE_MODE == same ]]; then checks+=("serve: same as before stop ✓")
  else checks+=("serve: as the unit sets it (the unit was down before the run) ✓"); fi

  wrong && return "$GUARD_CODE"
  checks+=("no restart by systemd, default ports ✓")
  checks+=("tailnet reachability $(tailnet_reachable)")
  ((${#HELD_NOW[@]})) && sum "held now   $(join_by , "${HELD_NOW[@]}") (the journal of this start)"
  sum "checks     ${checks[*]}"
  return 0
}

collect_held() {
  local line
  HELD_NOW=()
  while IFS= read -r line; do
    line=${line#*"$HOLDING_LINE"}
    line=${line//,/ }
    # shellcheck disable=SC2206
    HELD_NOW+=($line)
  done < <(journal_since_start | grep -F "$HOLDING_LINE" || true)
}

tailnet_reachable() {
  [[ ${SERVE_AFTER:-$SERVE_BEFORE} =~ ^(unavailable|unreadable|empty)$ ]] && { echo "- (no serve)"; return; }
  local host
  host=$(tailscale status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log((JSON.parse(s).Self?.DNSName??"").replace(/\.$/,""))}catch{}})' 2>/dev/null)
  [[ -n $host ]] || { echo "⚠ (informational)"; return; }
  if curl -fsS --max-time 10 -o /dev/null "https://$host:${PORTS[0]}/" 2>/dev/null; then echo "✓ (informational)"
  else echo "⚠ (informational)"; fi
}

journal_errors_for_exit8() {
  journal_since_start | grep -E 'error|Error|failed' | tail -n 50 | cut200 || true
}

# --- exit -------------------------------------------------------------------------------------

# Every exit runs this (section 3.1 "Any exit"). If the script stopped the unit and has not
# started it, it starts it, unless node_modules may not match the tree (9) or the start would apply
# a held deferred migration with no dump from this run (10), or the run set HOLD_DOWN. A script may
# define before_finish to clean up first; it may set FINISH_CODE.
finish() {
  local code=$1 down=0
  set +e
  [[ -n ${DBNAME_FILE:-} ]] && rm -f "$DBNAME_FILE"
  if declare -F before_finish >/dev/null; then before_finish; fi
  [[ -n ${FINISH_CODE:-} ]] && code=$FINISH_CODE
  if ((STOPPED && !STARTED && (!WAS_ACTIVE || HOLD_DOWN))); then
    # The unit was down before this run or must stay down, so nothing restarts it, whatever code.
    down=1
    if [[ -f $STATE/deps-untrusted ]]; then
      code=9
      [[ -n ${DOWN_REASON:-} ]] ||
        DOWN_REASON="dependencies do not match the code; run scripts/self-host/update-vm.sh when the network is back"
    fi
    [[ -n ${DOWN_REASON:-} ]] ||
      DOWN_REASON="the unit was not running before this run, and the run stopped before its start; see README \"Rakazo is down\""
  elif ((STOPPED && !STARTED && WAS_ACTIVE)); then
    if [[ -f $STATE/deps-untrusted ]]; then
      code=9
      DOWN_REASON="dependencies do not match the code; run scripts/self-host/update-vm.sh when the network is back"
    elif ((code == 6)); then
      :
    elif ((${#TRAP_DUE[@]} && !DUMP_TAKEN)); then
      code=10
      DOWN_REASON="a start would apply held deferred migration(s) $(join_by , "${TRAP_DUE[@]}") with no dump from this run; fix the backup, then run scripts/self-host/update-vm.sh"
    elif ! ports_free_for_start; then
      code=6
      DOWN_REASON="a port was taken after the stop: stop that process (above), then systemctl --user start $UNIT"
    else
      say "restarting $UNIT on $(g rev-parse --short=9 HEAD) (a migration run; see README)"
      if ((!DUMP_TAKEN)); then sum "⚠ restarted without a fresh backup; previous dump: $(newest_dump || echo none)"; fi
      start_unit >>"$RUN_LOG" 2>&1
      sleep 1
      if unit_restarted; then
        systemctl --user stop "$UNIT" >>"$RUN_LOG" 2>&1
        code=8
        DOWN_REASON="the unit crashed on the old code and systemd restarted it; it is stopped now. See the journal lines above, then ask Nat"
      elif unit_down; then
        code=8
        DOWN_REASON="the unit failed to start on the old code; see the journal lines above, then ask Nat"
      fi
    fi
  fi
  unguard_restart
  [[ -n ${FAIL_REASON:-} ]] || ((code == 0)) || FAIL_REASON="exit $code"
  if ((code == 0)); then say "$TITLE: OK"; else say "$TITLE: FAILED at ${STEP:-preflight}: $FAIL_REASON"; fi
  local line
  for line in "${SUMMARY[@]}"; do say "$line"; done
  [[ -n ${RUN_LOG:-} ]] && say "log        $RUN_LOG"
  if ((down || code == 6 || code == 8 || code == 9 || code == 10 || code == 11)); then
    if ((code == 8)); then
      say "journal since the start (filtered):"
      journal_errors_for_exit8
    fi
    mark_down "$code"
    say "RAKAZO IS DOWN: ${DOWN_REASON:-the unit is not running; see README \"Rakazo is down\"}"
  fi
  if [[ -n ${COPY_DIR:-} ]]; then
    ((code == 0)) && rm -rf -- "$COPY_DIR"
  fi
  prune_runs 2>/dev/null
  exit "$code"
}

# A signal ends the run through finish; a running install or generate is stopped first.
interrupted() {
  FAIL_REASON="interrupted ($1)"
  if [[ -n ${CHILD:-} ]]; then
    kill -TERM "$CHILD" 2>/dev/null
    wait "$CHILD" 2>/dev/null
  fi
  exit "$2"
}

init_run_state() {
  STOPPED=0 STARTED=0 WAS_ACTIVE=0 DUMP_TAKEN=0 STARTS=0 HOLD_DOWN=0 RESTART_GUARD=0
  TRAP_DUE=()
  DB_SEEN=() DB_APPLIED=()
  SERVE_BEFORE="" SERVE_AFTER="" SERVE_MODE=same START_NRESTARTS="" GUARD_REASON=""
  STEP=preflight
  SCRIPT_DIR=$COPY_DIR
  # shellcheck disable=SC2154
  trap 'finish $?' EXIT
  CHILD=""
  trap 'interrupted SIGTERM 143' TERM
  trap 'interrupted SIGINT 130' INT
}

# Shared preflight (section 3.1 step 0) for both scripts.
preflight_common() {
  [[ $(id -un) == "$RUN_USER" ]] || die 2 "run as $RUN_USER"
  g rev-parse --git-dir >/dev/null 2>&1 || die 2 "$ROOT is not a git checkout"
  acquire_lock
  print_markers
  systemd_ready
  # A run killed before its exit left the drop-in behind: this run's finish removes it.
  [[ -e $(restart_guard_file) ]] && RESTART_GUARD=1
  load_config
  check_unit_shape
  PG_ID=$(pg_container_id)
  [[ -n $PG_ID ]] || die 2 "no Postgres container for backend $CFG_db_backend (never created by this script)"
  if ! pg_running "$PG_ID"; then
    unit_down || die 2 "the Postgres container is stopped while $UNIT runs; ask Nat"
    pg_ensure_up "$PG_ID" || die 2 "the Postgres container is stopped and could not be started"
  fi
  check_settings
  check_git_position
  check_clean_tree
  check_ports_ours
  check_disk
}
