#!/usr/bin/env bash
# Updates the fork's self-hosted VM to the fork's main: stop, back up, fast-forward to the commit
# pinned at the only fetch, install, generate, start once, smoke test. Run inside the VM as the
# user the rakazo.service user unit runs as. Never run it from a hub session: running it is a
# deploy. Runbook: scripts/self-host/README.md. Design: docs/plans/self-host-vm-update.md.
#
# Usage: scripts/self-host/update-vm.sh [--probe] [--apply-deferred] [--allow-rolled-back]
#                                       [--clear-vite-cache]
# Exit codes (README "Exit codes"): 0 ok, 2 refused, 3 not a fast forward, 4 backup, 5 rolled back
# to the old code, 6/8/9/10/11 down, 7 degraded.
set -euo pipefail

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

probe_report() {
  systemd_ready
  local unit_text line key cmd
  unit_text=$(systemctl --user cat "$UNIT")
  echo "unit_hash=$(unit_hash)"
  while IFS= read -r line; do
    key=${line%%=*}
    key=$(echo "$key" | tr -d '[:space:]')
    case $key in
      ExecStart | ExecStartPre | ExecStartPost | ExecStop | ExecStopPost)
        cmd=$(echo "${line#*=}" | sed 's/^[-@+!:]*//' | awk '{print $1}')
        echo "unit $key command=$(basename "$cmd")$(compose_args "${line#*=}")"
        ;;
      EnvironmentFile) echo "unit EnvironmentFile=${line#*=}" ;;
    esac
  done <<<"$unit_text"
  systemctl --user show -p KillMode -p TimeoutStopUSec -p TimeoutStartUSec "$UNIT" | sed 's/^/unit /'
  if grep -Eq '^[[:space:]]*ExecStop(Post)?=.*compose.*[[:space:]](stop|down)' <<<"$unit_text"; then
    echo "postgres_stopped_by_unit=yes"
  else
    echo "postgres_stopped_by_unit=no"
  fi
  local expect=()
  if [[ -f $CONF ]]; then
    load_config_quiet
    if [[ ${CFG_db_backend:-} == compose && -n ${CFG_compose_project:-} ]]; then
      local published
      published=$(compose port postgres 5432 2>/dev/null | sed -n 1p || true)
      [[ -n $published ]] && expect=(--expect-port "${published##*:}")
    fi
  fi
  node "$SCRIPT_DIR/env-probe.mjs" --root "$ROOT" --unit-names "${expect[@]}" | sed 's/^/settings /'
  echo "serve $(serve_reading | paste -sd ';' -)"
  echo "host nproc=$(nproc) $(free -m | awk '/^Mem:/ {print "mem_total_mib=" $2 " mem_available_mib=" $7} /^Swap:/ {print "swap_total_mib=" $2}' | paste -sd ' ' -)"
  local others
  others=$(worker_processes | grep -c '^no ' || true)
  echo "other_workers=$others heartbeat_owner=$(stat -c %U "$HEARTBEAT_FILE" 2>/dev/null || echo none)"
  echo "origin=$(g remote get-url origin 2>/dev/null | sed -E 's#://[^/@]*@#://#')"
  if [[ -n $(journalctl --user -u "$UNIT" -n 5 -o cat 2>/dev/null) ]]; then echo "journal=unit"; else echo "journal=field"; fi
}

compose_args() {
  [[ $1 == *compose* ]] || return 0
  local project files
  project=$(grep -Eo '(-p|--project-name)[ =][^ ]+' <<<"$1" | sed -n 1p | sed -E 's/^(-p|--project-name)[ =]//')
  files=$(grep -Eo '(-f|--file)[ =][^ ]+' <<<"$1" | sed -E 's/^(-f|--file)[ =]//' | paste -sd ' ' -)
  echo " compose_project=${project:-default} compose_files=${files:-default}"
}

load_config_quiet() {
  local line key value
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%%#*}
    [[ $line == *=* ]] || continue
    key=$(echo "${line%%=*}" | tr -d '[:space:]')
    value=$(echo "${line#*=}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [[ $key =~ ^[a-z_]+$ ]] && printf -v "CFG_$key" '%s' "$value"
  done <"$CONF"
}

csv() { if (($#)); then join_by , "$@"; else echo none; fi; }

# Exit-5 path (section 3.1): install or generate failed on NEW, no start has happened since the
# stop, so the code goes back to OLD automatically and starts once.
roll_back_to_old() {
  step "automatic rollback to old"
  say "install or generate failed on $(g rev-parse --short=9 "$NEW"); going back to $(g rev-parse --short=9 "$OLD")"
  if ! reset_main_to "$OLD"; then
    DOWN_REASON="the tree could not be reset to the old commit; ask Nat (README \"Rakazo is down\")"
    die 9 "git reset --keep to the old commit failed"
  fi
  if ! install_and_generate 1; then
    DOWN_REASON="dependencies do not match the code; run scripts/self-host/update-vm.sh when the network is back"
    die 9 "install or generate failed on the old code too"
  fi
  clear_deps_marker
  restore_tracked_changes
  start_unit || die_port_taken
  local code=0
  smoke || code=$?
  sum "restarts   $STARTS (on the old code after the failed install)"
  case $code in
    0) die 5 "install or generate failed on the new code; rolled back to the old code, which passed the smoke test" ;;
    6) DOWN_REASON=$GUARD_REASON; die 6 "after the automatic rollback: $SMOKE_FAILED" ;;
    8) DOWN_REASON=${GUARD_REASON:-"the old code failed to start after the automatic rollback; ask Nat"}; die 8 "the old code failed to start" ;;
    *) die 7 "rolled back to the old code, but its smoke test failed: $SMOKE_FAILED" ;;
  esac
}

main() {
  if [[ -z ${RAKAZO_SELF_HOST_COPY:-} ]]; then
    # shellcheck source=lib.sh
    source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
    reexec_from_copy update-vm.sh "$@"
  fi
  COPY_DIR=$RAKAZO_SELF_HOST_COPY
  # shellcheck source=lib.sh
  source "$COPY_DIR/lib.sh"
  sh_paths
  local probe=0 apply_deferred=0 allow_rolled_back=0 clear_cache=0 arg
  for arg in "$@"; do
    case $arg in
      --probe) probe=1 ;;
      --apply-deferred) apply_deferred=1 ;;
      --allow-rolled-back) allow_rolled_back=1 ;;
      --clear-vite-cache) clear_cache=1 ;;
      -h | --help) usage; rm -rf -- "$COPY_DIR"; return 0 ;;
      *) echo "unknown option: $arg" >&2; usage >&2; rm -rf -- "$COPY_DIR"; return 2 ;;
    esac
  done
  if ((probe)); then
    SCRIPT_DIR=$COPY_DIR
    trap 'rm -rf -- "$COPY_DIR"' EXIT
    probe_report
    return 0
  fi

  TITLE="rakazo update"
  open_run_log update
  init_run_state
  preflight_common
  check_bootstrap_dump

  step "record"
  local marker_old
  marker_old=$(state_get "$STATE/deps-untrusted" old)
  OLD=${marker_old:-$(g rev-parse HEAD)}
  [[ -n $marker_old ]] && say "the run continues from $(g rev-parse --short=9 "$OLD"), the last commit the database was prepared for"
  write_state "$STATE/last-run" "run=$RUN_ID" "old=$OLD" "status=started"
  sum "old HEAD   $(g log -1 --format='%h  %s' "$OLD" | cut -c1-80)"

  step "fetch"
  timeout 300 git -C "$ROOT" fetch -q origin "+refs/heads/main:refs/remotes/origin/main" >>"$RUN_LOG" 2>&1 ||
    die 3 "git fetch origin main failed; nothing was stopped"
  NEW=$(g rev-parse --verify 'origin/main^{commit}')
  write_state "$STATE/last-run" "run=$RUN_ID" "old=$OLD" "new=$NEW" "status=fetched"
  note "pinned NEW=$NEW"
  g merge-base --is-ancestor HEAD "$NEW" || die 3 "origin/main is not a fast forward of the checkout; nothing was stopped"
  g merge-base --is-ancestor main "$NEW" || die 3 "origin/main is not a fast forward of main; nothing was stopped"
  sum "new HEAD   $(g log -1 --format='%h  %s' "$NEW" | cut -c1-80)  (pinned $NEW)"

  local rolled_from
  rolled_from=$(state_get "$STATE/rolled-back" from)
  if [[ -n $rolled_from ]]; then
    if [[ $rolled_from == "$NEW" ]] && ((!allow_rolled_back)); then
      die 2 "origin/main is still $(g rev-parse --short=9 "$NEW"), the commit that was rolled back; merge a fix first, or pass --allow-rolled-back"
    fi
    if [[ $rolled_from != "$NEW" ]] && g merge-base --is-ancestor "$rolled_from" "$NEW" 2>/dev/null; then
      sum "note       the new commit contains the rolled-back commit $(g rev-parse --short=9 "$rolled_from")"
    fi
  fi

  local name old_folders
  old_folders=$(migrations_at "$OLD")
  NEW_DEFERRED=()
  for name in $(deferred_at "$NEW"); do
    grep -qxF -- "$name" <<<"$old_folders" || NEW_DEFERRED+=("$name")
  done
  db_status || die 2 "could not read the deferred-migration state from Postgres; nothing was stopped"
  local new_count
  new_count=$(comm -13 <(sort <<<"$old_folders") <(migrations_at "$NEW" | sort) | grep -c . || true)
  mapfile -t DUE_DEFERRED < <(due_at "$NEW")
  mapfile -t TRAP_DUE < <(due_at HEAD)
  local applied_line=-1 applied_before=("${DB_APPLIED[@]}")
  if ((DB_FRESH)); then
    sum "migrations fresh database: every migration applies at the start"
  else
    local deferred_new to_apply=()
    deferred_new=$(deferred_at "$NEW")
    # What the start applies: NEW's ordinary migrations not applied yet, then the due held ones.
    for name in $(migrations_at "$NEW"); do
      in_list "$name" "${DB_APPLIED[@]}" && continue
      grep -qxF -- "$name" <<<"$deferred_new" && continue
      to_apply+=("$name")
    done
    for name in "${DUE_DEFERRED[@]}"; do to_apply+=("$name (held by an earlier run)"); done
    sum "migrations $new_count new; held back: $(csv "${NEW_DEFERRED[@]}") (applies at the next start of any kind)"
    applied_line=${#SUMMARY[@]}
    sum "           applies at start: $(csv "${to_apply[@]}") (plan before the stop)"
  fi

  if [[ $OLD == "$NEW" ]] && ((${#DUE_DEFERRED[@]})) && ((!apply_deferred)); then
    local names
    names=$(csv "${DUE_DEFERRED[@]}")
    if [[ -f $STATE/down-since ]] || unit_down; then
      die 2 "Rakazo is down and a start applies held deferred migration(s) $names. Either run scripts/self-host/update-vm.sh --apply-deferred to start on the current code and apply them, or scripts/self-host/rollback-vm.sh to go back"
    fi
    die 2 "repair run: a restart now applies held deferred migration(s) $names and ends the code-only rollback window; pass --apply-deferred to do it anyway"
  fi

  record_serve_before
  stop_unit
  ensure_postgres
  backup_db
  write_state "$STATE/last-run" "run=$RUN_ID" "old=$OLD" "new=$NEW" "backup=$BACKUP_PATH" "status=backed-up"

  step "update"
  mark_deps_untrusted "$OLD" "$NEW"
  local moved=0
  if [[ $(g rev-parse HEAD) == "$NEW" && -n $(g symbolic-ref -q HEAD || true) ]]; then
    moved=1
  elif { [[ -n $(g symbolic-ref -q HEAD || true) ]] || g switch -q main >>"$RUN_LOG" 2>&1; } &&
    g merge -q --ff-only "$NEW" >>"$RUN_LOG" 2>&1 && [[ $(g rev-parse HEAD) == "$NEW" ]]; then
    moved=1
  fi
  if ((!moved)); then
    if [[ $(g rev-parse HEAD) != "$OLD" || -n $(g status --porcelain --untracked-files=no) ]]; then
      reset_main_to "$OLD" && [[ -z $(g status --porcelain --untracked-files=no) ]] ||
        die 9 "the fast-forward failed and the tree could not be reset to the old commit"
    fi
    if [[ -n $marker_old ]]; then
      # node_modules is whatever the cut-off run left, and this run installed nothing.
      DOWN_REASON="dependencies do not match the code; run scripts/self-host/update-vm.sh again (it installs before it starts), or ask Nat"
      die 9 "git merge --ff-only to the pinned commit failed after an earlier run was cut off; not started"
    fi
    clear_deps_marker
    die 3 "git merge --ff-only to the pinned commit failed"
  fi

  step "install"
  install_and_generate 0 || roll_back_to_old
  clear_deps_marker
  restore_tracked_changes

  step "prepare start"
  local cache_cleared=0
  if ((${#NEW_DEFERRED[@]})); then
    clear_vite_cache "a deferred migration is held back, so there is no retry"
    cache_cleared=1
  elif ((clear_cache)); then
    clear_vite_cache "--clear-vite-cache"
    cache_cleared=1
  fi

  step "start"
  start_unit || die_port_taken
  local code=0
  smoke || code=$?
  if ((code == 7 && SMOKE_RETRYABLE)); then
    if ((${#NEW_DEFERRED[@]} == 0 && ${#HELD_NOW[@]} == 0)); then
      say "module graph or journal check failed; retrying once with a cleared Vite cache"
      step "retry"
      systemctl --user stop "$UNIT" || true
      STARTED=0
      if ! wait_ports_free; then
        DOWN_REASON="a port is still held after the stop: stop that process (above), then systemctl --user start $UNIT"
        die 6 "port still held after the retry's stop"
      fi
      clear_vite_cache "retry after a failed module graph or journal check"
      start_unit || die_port_taken
      code=0
      smoke || code=$?
    else
      local held
      mapfile -t held < <(printf '%s\n' "${NEW_DEFERRED[@]}" "${HELD_NOW[@]}" | grep . | sort -u)
      ((cache_cleared)) || note "cache was not cleared before the start"
      die 7 "held-back deferred migration(s) $(csv "${held[@]}"): a restart now applies them. Roll back code-only (scripts/self-host/rollback-vm.sh), or run update-vm.sh --clear-vite-cache --apply-deferred to retry on the new code"
    fi
  fi
  sum "restarts   $STARTS (migration runs this update: $STARTS)"
  sum "rollback   scripts/self-host/rollback-vm.sh (code only; forgets \"held back\" above so the next update holds it again; refused once it has been applied)"
  sum "           database restore: rollback-vm.sh --restore-db --yes-lose-writes-since $RUN_STAMP (not rehearsed yet; ask Nat)"
  case $code in
    0) ;;
    6) DOWN_REASON=$GUARD_REASON; die 6 "$SMOKE_FAILED" ;;
    8) DOWN_REASON=${GUARD_REASON:-"the unit failed on the new code; roll back with scripts/self-host/rollback-vm.sh or ask Nat"}; die 8 "the unit failed after the start" ;;
    *) die 7 "the unit runs, but a check failed: $SMOKE_FAILED" ;;
  esac

  local rows_before=$DB_APPLIED_COUNT
  if db_status; then
    sum "prisma     _prisma_migrations applied rows: $rows_before before, $DB_APPLIED_COUNT after"
    if ((applied_line >= 0)); then
      local applied_now=()
      for name in "${DB_APPLIED[@]}"; do
        in_list "$name" "${applied_before[@]}" || applied_now+=("$name")
      done
      SUMMARY[applied_line]="           applied at start: $(csv "${applied_now[@]}") (_prisma_migrations after the start)"
    fi
  fi
  rm -f "$STATE/rolled-back" "$STATE/down-since"
  write_state "$STATE/last-run" "run=$RUN_ID" "old=$OLD" "new=$NEW" "backup=$BACKUP_PATH" \
    "held=$(csv "${NEW_DEFERRED[@]}")" "status=ok"
  STEP=done
  return 0
}

main "$@"
exit $?
