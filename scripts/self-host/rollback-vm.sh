#!/usr/bin/env bash
# Code-only rollback for the fork's self-hosted VM (docs/plans/self-host-vm-update.md, section 12).
# Moves main back to the commit the last update started from, with the unit stopped, and forgets
# the rolled-back run's held-back deferred migrations so the next update holds them again. Refuses
# when one of them was already applied: then only a database restore helps (ask Nat). Running it is
# a deploy. Runbook: scripts/self-host/README.md.
#
# Usage: scripts/self-host/rollback-vm.sh [--to <sha>]
# Exit codes as update-vm.sh (README "Exit codes").
set -euo pipefail

usage() {
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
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
  local to=""
  while (($#)); do
    case $1 in
      --to)
        if [[ -z ${2:-} ]]; then
          echo "--to needs a commit" >&2
          usage >&2
          rm -rf -- "$COPY_DIR"
          return 2
        fi
        to=$2
        shift 2
        ;;
      --restore-db)
        echo "--restore-db is not available yet (PR B). A database restore is done by hand with Nat (README \"Database restore\")." >&2
        rm -rf -- "$COPY_DIR"
        return 2
        ;;
      -h | --help) usage; rm -rf -- "$COPY_DIR"; return 0 ;;
      *) echo "unknown option: $1" >&2; usage >&2; rm -rf -- "$COPY_DIR"; return 2 ;;
    esac
  done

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
  local repair=0
  if [[ $target == "$from" ]]; then
    [[ -f $STATE/deps-untrusted ]] || die 2 "the checkout is already at $(g rev-parse --short=9 "$target"); nothing to roll back"
    repair=1
    say "an earlier rollback stopped before its install finished; this run installs and starts $(g rev-parse --short=9 "$target")"
  fi
  g merge-base --is-ancestor "$target" "$from" ||
    die 2 "$(g rev-parse --short=9 "$target") is not an ancestor of the checkout; ask Nat"
  g merge-base --is-ancestor "$target" origin/main ||
    die 2 "$(g rev-parse --short=9 "$target") is not on origin/main (dev.mjs would give it a branch database)"
  OLD=$target
  sum "from       $(g log -1 --format='%h  %s' "$from" | cut -c1-80)"
  sum "to         $(g log -1 --format='%h  %s' "$target" | cut -c1-80)"

  local name target_folders gone=() applied=() forget=()
  target_folders=$(migrations_at "$target")
  if ((!repair)); then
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
    die 2 "deferred migration(s) $(csv "${applied[@]}") already applied, so the old code would read what they dropped. A code-only rollback is refused: it needs --restore-db (PR B, not available yet), so restore by hand with Nat (README \"Database restore\")"
  fi
  mapfile -t TRAP_DUE < <(due_at HEAD)
  local due_target
  mapfile -t due_target < <(due_at "$target")

  SERVE_BEFORE=$(serve_reading)
  [[ $(unit_state) == active ]] && WAS_ACTIVE=1
  stop_unit
  ensure_postgres

  step "forget held-back migrations"
  if ((${#forget[@]})); then
    local code=0
    forget_held_back "${forget[@]}" || code=$?
    if ((code == 3)); then
      # TRAP_DUE was read before the stop; the migration is applied now, so it is no longer due.
      if db_status; then mapfile -t TRAP_DUE < <(due_at HEAD); fi
      die 2 "a held-back migration was applied while the rollback ran; nothing was forgotten. Restore by hand with Nat (README \"Database restore\")"
    elif ((code != 0)); then
      die 4 "could not forget the held-back migrations (run log); nothing was forgotten"
    fi
    note "forgot: $(csv "${forget[@]}")"
    local still=() item
    for item in "${TRAP_DUE[@]}"; do in_list "$item" "${forget[@]}" || still+=("$item"); done
    TRAP_DUE=("${still[@]}")
  fi
  sum "forgotten  $(csv "${forget[@]}") (held back again at the next update)"
  sum "applied    at this start: $(csv "${due_target[@]}") (held by an earlier run, in the old code's folder)"

  step "reset"
  mark_deps_untrusted "$target" "$from"
  if ((repair)); then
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
    DOWN_REASON="dependencies do not match the code; run scripts/self-host/rollback-vm.sh again when the network is back"
    die 9 "install or generate failed on the rollback target"
  fi
  clear_deps_marker
  restore_tracked_changes

  step "start"
  start_unit
  local smoke_code=0
  smoke || smoke_code=$?
  sum "restarts   $STARTS (migration runs this rollback: $STARTS)"
  sum "next       update-vm.sh refuses $(g rev-parse --short=9 "$from") again until a later commit is merged (or --allow-rolled-back)"
  case $smoke_code in
    0) ;;
    8) DOWN_REASON="the unit failed on the rollback target; ask Nat"; die 8 "the unit failed after the start" ;;
    *) die 7 "the unit runs, but a check failed: $SMOKE_FAILED" ;;
  esac
  rm -f "$STATE/down-since"
  STEP=done
  return 0
}

main "$@"
exit $?
