#!/usr/bin/env bash
# Rollback for the fork's self-hosted VM (docs/plans/self-host-vm-update.md, section 12).
# Code only (default): moves main back to the commit the last update started from, with the unit
# stopped, and forgets the rolled-back run's held-back deferred migrations so the next update holds
# them again. Refuses when one of them was already applied: then only --restore-db helps.
# --restore-db also restores the last update's dump into a temp database, checks it against the
# dump's .meta, and swaps it in; the previous database is kept, never dropped. Writes since the dump
# are lost. Running it is a deploy, and the restore is Nat's decision. Runbook: README.md here.
#
# Usage: scripts/self-host/rollback-vm.sh [--to <sha>]
#        scripts/self-host/rollback-vm.sh --restore-db --yes-lose-writes-since <dump stamp>
#                                         [--to <sha> --dump <path>]
# Exit codes as update-vm.sh (README "Exit codes").
set -euo pipefail

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
}

csv() { if (($#)); then join_by , "$@"; else echo none; fi; }

# Section 12 step 2: delete the rows that say these migrations were seen, in one transaction that
# first checks none of them was applied. Returns 3 when one was.
forget_held_back() {
  local name quoted=()
  for name in "$@"; do
    [[ $name =~ ^[A-Za-z0-9_]+$ ]] || die 2 "unexpected migration folder name"
    quoted+=("'$name'")
  done
  local list
  list="ARRAY[$(join_by , "${quoted[@]}")]::text[]"
  local err
  err=$(mktemp "$STATE/.forget-XXXXXX")
  if printf '%s\n' "BEGIN;" \
    "DO \$\$ BEGIN IF EXISTS (SELECT 1 FROM \"_prisma_migrations\" WHERE migration_name = ANY($list) AND finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN RAISE EXCEPTION 'rakazo-update: already applied'; END IF; END \$\$;" \
    "DELETE FROM \"_deferred_migrations\" WHERE name = ANY($list);" \
    "COMMIT;" | psql_in >>"$RUN_LOG" 2>"$err"; then
    rm -f "$err"
    return 0
  fi
  local applied=0
  grep -q 'rakazo-update: already applied' "$err" && applied=1
  cut200 <"$err" >>"$RUN_LOG"
  rm -f "$err"
  ((applied)) && return 3
  return 1
}

# --- --restore-db (section 12) ----------------------------------------------------------------
# Inside the container $1 is the live database and $2 this run's stamp; the names are built there.
# The owner is read from pg_database.datdba inside the container and never reaches the host.
# shellcheck disable=SC2016
PSQL_ADMIN='exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v db="$1" -v tmp="$1_restore_$2" -v keep="$1_prerollback_$2" -f -'
# shellcheck disable=SC2016
PSQL_TMP='exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1_restore_$2" -f -'
# shellcheck disable=SC2016
PG_LOAD='owner=$(psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1_restore_$2" -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()" </dev/null) && test -n "$owner" && exec pg_restore --exit-on-error --single-transaction --no-owner --role="$owner" -U "$POSTGRES_USER" -d "$1_restore_$2"'

admin() { printf '%s\n' "$@" | pg_sh "$PSQL_ADMIN" "$RUN_STAMP" >>"$RUN_LOG" 2>&1; }
live_present() {
  [[ $(printf '%s\n' "SELECT count(*) FROM pg_database WHERE datname = :'db';" |
    pg_sh "$PSQL_ADMIN" "$RUN_STAMP" 2>>"$RUN_LOG") == 1 ]]
}

# Before the stop: the stamp names the dump, the dump belongs to the target, .meta exists, the
# dump is readable, and the new names fit Postgres's 63 bytes.
check_restore_inputs() { # dump since target
  local dump=$1 since=$2 target=$3 base
  base=$(basename -- "$dump")
  [[ -f $dump && $base =~ ^rakazo-([0-9]{8}T[0-9]{6}Z)-([0-9a-f]{7,40})(-[0-9]+)?\.dump$ ]] ||
    die 2 "$dump is not a dump update-vm.sh wrote (rakazo-<stamp>-<commit>.dump); nothing was stopped"
  local stamp=${BASH_REMATCH[1]} sha=${BASH_REMATCH[2]}
  [[ $since == "$stamp" ]] ||
    die 2 "--yes-lose-writes-since $since does not match the dump's stamp $stamp; nothing was stopped"
  [[ $target == "$sha"* ]] ||
    die 2 "the dump was taken on $sha, not on the rollback target $(g rev-parse --short=9 "$target"); nothing was stopped"
  RESTORE_META=${dump%.dump}.meta
  [[ -f $RESTORE_META ]] || die 2 "no .meta beside the dump, so a restore could not be checked; nothing was stopped"
  awk '/^db(setting|comment) / && (NF != 2 || $2 !~ /^([0-9a-f][0-9a-f])+$/) { bad = 1 } END { exit bad }' \
    "$RESTORE_META" || die 2 "the dump's .meta has an unreadable database setting or comment; nothing was stopped"
  local bytes
  bytes=$(printf '%s' "$DBNAME" | LC_ALL=C wc -c)
  ((bytes + ${#RUN_STAMP} + 13 <= 63)) ||
    die 2 "the database name is too long for <name>_prerollback_<stamp> (63 bytes); nothing was stopped"
  verify_dump "$dump" || die 2 "the dump is empty or pg_restore --list cannot read it; nothing was stopped"
  RESTORE_DUMP=$dump
  TMP_DB="${DBNAME}_restore_$RUN_STAMP"
  KEEP_DB="${DBNAME}_prerollback_$RUN_STAMP"
}

# The settings and comment the dump's database had, set on the temp database before the swap so
# that the check below covers them and a failure leaves the live database untouched.
apply_db_settings() {
  local kind hex settings=() comment="" sql=()
  while read -r kind hex; do
    case $kind in
      dbsetting) settings+=("convert_from(decode('$hex', 'hex'), 'UTF8')") ;;
      dbcomment) comment=$hex ;;
    esac
  done < <(grep -E '^db(setting|comment) ' "$RESTORE_META" || true)
  if ((${#settings[@]})); then
    # List-valued settings are stored ready to use; any other value is quoted as one literal.
    sql+=("SELECT format('ALTER DATABASE %I SET %I TO %s', :'tmp', split_part(s, '=', 1), CASE WHEN split_part(s, '=', 1) IN ('search_path', 'temp_tablespaces', 'session_preload_libraries', 'local_preload_libraries') THEN substr(s, strpos(s, '=') + 1) ELSE quote_literal(substr(s, strpos(s, '=') + 1)) END) FROM unnest(ARRAY[$(join_by , "${settings[@]}")]) s \gexec")
  fi
  if [[ -n $comment ]]; then
    sql+=("SELECT format('COMMENT ON DATABASE %I IS %L', :'tmp', convert_from(decode('$comment', 'hex'), 'UTF8')) \gexec")
  fi
  ((${#sql[@]})) || return 0
  admin "${sql[@]}"
}

# pg_restore --no-owner leaves the temp database's own public schema owned by pg_database_owner.
# When the dump's database had given it to a role, the .meta names that role: set it again so the
# check below compares like with like and still catches any other owner.
restore_public_owner() {
  local owner hex
  owner=$(sed -n 's/^schema public //p' "$RESTORE_META")
  [[ -n $owner && $owner != pg_database_owner ]] || return 0
  hex=$(printf '%s' "$owner" | od -An -v -tx1 | tr -d ' \n')
  printf '%s\n' "SELECT format('ALTER SCHEMA public OWNER TO %I', convert_from(decode('$hex', 'hex'), 'UTF8')) \gexec" |
    pg_sh "$PSQL_TMP" "$RUN_STAMP" >>"$RUN_LOG" 2>&1
}

# The temp database against the dump's .meta: the same query, the same answer.
check_restored() {
  local prisma=0 deferred=0 want got kinds
  if grep -q '^prisma_migrations ' "$RESTORE_META"; then prisma=1; fi
  if grep -q '^deferred ' "$RESTORE_META"; then deferred=1; fi
  want=$(<"$RESTORE_META")
  got=$(meta_sql "$prisma" "$deferred" | pg_sh "$PSQL_TMP" "$RUN_STAMP" 2>>"$RUN_LOG") ||
    die 4 "could not read the restored temp database; the live database is untouched"
  if [[ $got != "$want" ]]; then
    # Only the kinds of differing lines are shown: the lines themselves name roles.
    kinds=$(LC_ALL=C comm -3 <(LC_ALL=C sort <<<"$want") <(LC_ALL=C sort <<<"$got") |
      awk '{ n[$1]++ } END { for (k in n) printf "%s%s %d", (s++ ? ", " : ""), k, n[k] }')
    die 4 "the restored temp database does not match the dump's .meta (differing lines: $kinds); the live database is untouched"
  fi
}

# Section 12 steps 2-3. Before the renames any failure leaves the live database untouched; the
# temp database is dropped by before_finish, and the trap starts the unit on the unchanged tree.
restore_database() {
  backup_db "pre-rollback-$RUN_STAMP" "safety"
  step "restore"
  admin "SELECT format('CREATE DATABASE %I OWNER %I', :'tmp', pg_get_userbyid(datdba)) FROM pg_database WHERE datname = :'db' \gexec" ||
    die 4 "could not create the temp database; the live database is untouched"
  RESTORE_PHASE=temp
  pg_sh "$PG_LOAD" "$RUN_STAMP" <"$RESTORE_DUMP" >>"$RUN_LOG" 2>&1 ||
    die 4 "pg_restore into the temp database failed (run log); the live database is untouched"
  restore_public_owner ||
    die 4 "could not give the temp database's public schema the dump's owner; the live database is untouched"
  apply_db_settings ||
    die 4 "could not set the dump's database settings or comment on the temp database; the live database is untouched"
  check_restored
  sum "restore    $(basename "$RESTORE_DUMP"): _prisma_migrations count and catalog snapshot match its .meta ✓"

  step "swap"
  local try
  for try in 1 2 3 4 5; do
    # The unit is stopped; whatever is still connected is cut off so the rename can run.
    admin "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'db' AND pid <> pg_backend_pid();" \
      "SELECT format('ALTER DATABASE %I RENAME TO %I', :'db', :'keep') \gexec" && break
    if ((try == 5)); then
      live_present || RESTORE_PHASE=swapping
      die 4 "could not rename the live database out of the way (still in use?)"
    fi
    sleep 1
  done
  RESTORE_PHASE=swapping
  admin "SELECT format('ALTER DATABASE %I RENAME TO %I', :'tmp', :'db') \gexec" ||
    die 4 "could not rename the restored database into place"
  RESTORE_PHASE=swapped
  # From here only the rollback target may start: the old tree would migrate the restored database.
  HOLD_DOWN=1
  DOWN_REASON="the database is restored, but the old code did not start; run scripts/self-host/rollback-vm.sh (without --restore-db) to finish, or ask Nat"
  sum "database   restored; the previous one is kept as $KEEP_DB (this script never drops it)"
  sum "drop later DROP DATABASE \"${KEEP_DB//\"/\"\"}\";  (Nat, once the restored app is checked; README \"Database restore\")"
}

# Runs from finish on every exit: puts the live database back if the swap stopped halfway, then
# drops the temp database. Never touches the previous database except to rename it back.
before_finish() {
  if [[ ${RESTORE_PHASE:-none} == swapping ]]; then
    if admin "SELECT format('ALTER DATABASE %I RENAME TO %I', :'keep', :'db') \gexec" && live_present; then
      say "renamed the previous database back; the live database is as it was"
      RESTORE_PHASE=temp
    else
      restore_lost
      return
    fi
  fi
  [[ ${RESTORE_PHASE:-none} == temp ]] || return 0
  if ! live_present; then
    restore_lost
    return
  fi
  admin "SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'tmp') \gexec" ||
    sum "⚠ could not drop the temp database $TMP_DB; drop it with Nat"
  RESTORE_PHASE=none
}

# No database carries the live name: a start would fail, or for the managed backend dev.mjs would
# create an empty one. Stay down for Nat.
restore_lost() {
  HOLD_DOWN=1
  FINISH_CODE=11
  DOWN_REASON="no database has the live name; the previous one should be $KEEP_DB and the restored one $TMP_DB. Do not start the unit; ask Nat (README \"Database restore\")"
}

main() {
  if [[ -z ${RAKAZO_SELF_HOST_COPY:-} ]]; then
    # shellcheck source=lib.sh
    source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
    reexec_from_copy rollback-vm.sh "$@"
  fi
  COPY_DIR=$RAKAZO_SELF_HOST_COPY
  # shellcheck source=lib.sh
  source "$COPY_DIR/lib.sh"
  sh_paths
  local to="" restore=0 since="" dump=""
  bad_usage() { echo "$1" >&2; usage >&2; rm -rf -- "$COPY_DIR"; exit 2; }
  while (($#)); do
    case $1 in
      --to)
        [[ -n ${2:-} ]] || bad_usage "--to needs a commit"
        to=$2
        shift 2
        ;;
      --dump)
        [[ -n ${2:-} ]] || bad_usage "--dump needs a path"
        dump=$2
        shift 2
        ;;
      --yes-lose-writes-since)
        [[ -n ${2:-} ]] || bad_usage "--yes-lose-writes-since needs the dump's stamp"
        since=$2
        shift 2
        ;;
      --restore-db) restore=1; shift ;;
      -h | --help) usage; rm -rf -- "$COPY_DIR"; return 0 ;;
      *) bad_usage "unknown option: $1" ;;
    esac
  done
  if ((restore)); then
    [[ -n $since ]] ||
      bad_usage "--restore-db loses every write since the dump: pass --yes-lose-writes-since <the dump's stamp>"
    [[ -n $to && -n $dump || -z $to && -z $dump ]] || bad_usage "--to and --dump go together with --restore-db"
  elif [[ -n $since || -n $dump ]]; then
    bad_usage "--yes-lose-writes-since and --dump need --restore-db"
  fi

  TITLE="rakazo rollback"
  open_run_log rollback
  init_run_state
  preflight_common

  step "target"
  local from target
  from=$(g rev-parse HEAD)
  if [[ -n $to ]]; then
    target=$(g rev-parse --verify --quiet "$to^{commit}") || die 2 "--to $to is not a commit in the checkout"
  else
    target=$(state_get "$STATE/deps-untrusted" old)
    [[ -n $target ]] || target=$(state_get "$STATE/last-run" old)
    [[ -n $target ]] || die 2 "no earlier update is recorded; pass --to <sha>"
  fi
  local repair=0 same=0
  if [[ $target == "$from" ]]; then
    if [[ -f $STATE/deps-untrusted ]]; then
      repair=1
      say "an earlier rollback stopped before its install finished; this run installs and starts $(g rev-parse --short=9 "$target")"
    elif ((restore)); then
      same=1
    else
      die 2 "the checkout is already at $(g rev-parse --short=9 "$target"); nothing to roll back"
    fi
  fi
  g merge-base --is-ancestor "$target" "$from" ||
    die 2 "$(g rev-parse --short=9 "$target") is not an ancestor of the checkout; ask Nat"
  g merge-base --is-ancestor "$target" origin/main ||
    die 2 "$(g rev-parse --short=9 "$target") is not on origin/main (dev.mjs would give it a branch database)"
  OLD=$target
  sum "from       $(g log -1 --format='%h  %s' "$from" | cut -c1-80)"
  sum "to         $(g log -1 --format='%h  %s' "$target" | cut -c1-80)"
  if ((restore)); then
    [[ -n $dump ]] || dump=$(state_get "$STATE/last-run" backup)
    [[ -n $dump ]] || die 2 "the last update recorded no dump; pass --to <sha> --dump <path>"
    check_restore_inputs "$dump" "$since" "$target"
  fi

  local name target_folders gone=() applied=() forget=()
  target_folders=$(migrations_at "$target")
  # A restore brings back a database from before the rolled-back run: nothing of it to forget.
  if ((!repair && !restore)); then
    for name in $(deferred_at "$from"); do
      grep -qxF -- "$name" <<<"$target_folders" || gone+=("$name")
    done
  fi
  db_status || die 2 "could not read the deferred-migration state from Postgres; nothing was stopped"
  for name in "${gone[@]}"; do
    if in_list "$name" "${DB_APPLIED[@]}"; then applied+=("$name")
    elif in_list "$name" "${DB_SEEN[@]}"; then forget+=("$name"); fi
  done
  if ((${#applied[@]})); then
    die 2 "deferred migration(s) $(csv "${applied[@]}") already applied, so the old code would read what they dropped. A code-only rollback is refused: it needs --restore-db, which loses writes since the dump; ask Nat (README \"Database restore\")"
  fi
  mapfile -t TRAP_DUE < <(due_at HEAD)
  local due_target
  mapfile -t due_target < <(due_at "$target")

  record_serve_before
  stop_unit
  ensure_postgres

  if ((restore)); then
    restore_database
    sum "forgotten  none (the restored database predates the rolled-back update)"
    sum "applied    at this start: any deferred migration the restored database had already seen (journal)"
  fi
  ((restore)) || step "forget held-back migrations"
  if ((${#forget[@]})); then
    local code=0
    forget_held_back "${forget[@]}" || code=$?
    if ((code == 3)); then
      # TRAP_DUE was read before the stop; the migration is applied now, so it is no longer due.
      if db_status; then mapfile -t TRAP_DUE < <(due_at HEAD); fi
      die 2 "a held-back migration was applied while the rollback ran; nothing was forgotten. It needs --restore-db; ask Nat (README \"Database restore\")"
    elif ((code != 0)); then
      die 4 "could not forget the held-back migrations (run log); nothing was forgotten"
    fi
    note "forgot: $(csv "${forget[@]}")"
    local still=() item
    for item in "${TRAP_DUE[@]}"; do in_list "$item" "${forget[@]}" || still+=("$item"); done
    TRAP_DUE=("${still[@]}")
  fi
  if ((!restore)); then
    sum "forgotten  $(csv "${forget[@]}") (held back again at the next update)"
    sum "applied    at this start: $(csv "${due_target[@]}") (held by an earlier run, in the old code's folder)"
  fi

  step "reset"
  mark_deps_untrusted "$target" "$from"
  if ((repair || same)); then
    :
  elif ! reset_main_to "$target"; then
    if [[ $(g rev-parse HEAD) == "$from" && -z $(g status --porcelain --untracked-files=no) ]]; then
      clear_deps_marker
      die 3 "git reset --keep to $(g rev-parse --short=9 "$target") failed; nothing moved"
    fi
    DOWN_REASON="the tree could not be moved to the rollback target; ask Nat (README \"Rakazo is down\")"
    die 9 "git reset --keep failed"
  else
    write_state "$STATE/rolled-back" "from=$from" "to=$target" "at=$(date -u +%FT%TZ)"
  fi

  step "install"
  if ! install_and_generate 1; then
    DOWN_REASON="dependencies do not match the code; run scripts/self-host/rollback-vm.sh$(if ((restore)); then echo ' (without --restore-db)'; fi) again when the network is back"
    die 9 "install or generate failed on the rollback target"
  fi
  clear_deps_marker
  restore_tracked_changes

  step "start"
  start_unit || die_port_taken
  local smoke_code=0
  smoke || smoke_code=$?
  sum "restarts   $STARTS (migration runs this rollback: $STARTS)"
  ((same)) || sum "next       update-vm.sh refuses $(g rev-parse --short=9 "$from") again until a later commit is merged (or --allow-rolled-back)"
  case $smoke_code in
    0) ;;
    6) DOWN_REASON=$GUARD_REASON; die 6 "$SMOKE_FAILED" ;;
    8) DOWN_REASON=${GUARD_REASON:-"the unit failed on the rollback target; ask Nat"}; die 8 "the unit failed after the start" ;;
    *) die 7 "the unit runs, but a check failed: $SMOKE_FAILED" ;;
  esac
  rm -f "$STATE/down-since"
  STEP=done
  return 0
}

main "$@"
exit $?
