#!/usr/bin/env bash
# Runs the .meta snapshot, the restore and its check from lib.sh and rollback-vm.sh against a real
# Postgres in a scratch container (the T1 shims only pattern-match the SQL). self-host.test.mjs
# calls it once per container in RAKAZO_SELF_HOST_TEST_PG_CONTAINER; README "Tests" says how.
# The container must be disposable: this creates and drops databases and roles named pgtest_*,
# and creates the cluster-wide role rakazo_app when it is missing.
#
# Usage: real-postgres.test.sh <container> <work dir> stock|public-owned
#   stock         public is owned by pg_database_owner, as in the Compose Postgres
#   public-owned  public was given to another role; the restore must set that owner again
set -euo pipefail

CONTAINER=$1 WORK=$2 MODE=$3
[[ $MODE == stock || $MODE == public-owned ]] || { echo "unknown mode $MODE" >&2; exit 2; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=lib.sh
source "$HERE/lib.sh"
# rollback-vm.sh's functions without its last lines, which run main.
# shellcheck source=rollback-vm.sh
source <(sed '/^main "\$@"$/,$d' "$HERE/rollback-vm.sh")

pg_sh() {
  local script=$1
  shift
  docker exec -i "$CONTAINER" sh -c "$script" sh "$DBNAME" "$@"
}
fail() { echo "FAIL: $*" >&2; exit 1; }

RUN_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
RUN_LOG="$WORK/run.log"
BACKUPS="$WORK/backups"
DBNAME="pgtest_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
SCHEMA_OWNER="${DBNAME}_owner"
TMP_DB="${DBNAME}_restore_$RUN_STAMP"
KEEP_DB="${DBNAME}_prerollback_$RUN_STAMP"
DB_FRESH=0
DB_SEEN=(20260201000000_drop_legacy)
: >"$RUN_LOG"

# shellcheck disable=SC2016
ON_POSTGRES='exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -f -'
# shellcheck disable=SC2016
ON_DB='exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -f -'
on_postgres() { printf '%s\n' "$@" | pg_sh "$ON_POSTGRES"; }
on_db() { printf '%s\n' "$@" | pg_sh "$ON_DB"; }
on_named() { # database sql...
  local db=$1
  shift
  # shellcheck disable=SC2016
  printf '%s\n' "$@" | pg_sh 'exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$2" -f -' "$db"
}

cleanup() {
  on_postgres "DROP DATABASE IF EXISTS \"$TMP_DB\" WITH (FORCE);" \
    "DROP DATABASE IF EXISTS \"$KEEP_DB\" WITH (FORCE);" \
    "DROP DATABASE IF EXISTS \"$DBNAME\" WITH (FORCE);" \
    "DROP ROLE IF EXISTS \"$SCHEMA_OWNER\";" >/dev/null 2>&1 || echo "could not clean up $DBNAME*" >&2
}
trap cleanup EXIT

# Like the Compose database: created by POSTGRES_USER, which owns it. Roles and grants as the
# row_level_security migration sets them up.
on_postgres "CREATE DATABASE \"$DBNAME\";" \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN CREATE ROLE rakazo_app NOLOGIN; END IF; END \$\$;" \
  "CREATE ROLE \"$SCHEMA_OWNER\" NOLOGIN;" \
  "ALTER DATABASE \"$DBNAME\" SET timezone TO 'UTC';" \
  "ALTER DATABASE \"$DBNAME\" SET search_path TO public, extra;" \
  "COMMENT ON DATABASE \"$DBNAME\" IS 'it''s a scratch database';"
on_db "CREATE EXTENSION pgcrypto;" \
  "CREATE TABLE \"_prisma_migrations\" (id text PRIMARY KEY, migration_name text NOT NULL, finished_at timestamptz, rolled_back_at timestamptz);" \
  "INSERT INTO \"_prisma_migrations\" VALUES ('1', '20260101000000_init', now(), NULL), ('2', '20260115000000_add_items', now(), NULL);" \
  "CREATE TABLE \"_deferred_migrations\" (name text PRIMARY KEY);" \
  "INSERT INTO \"_deferred_migrations\" VALUES ('20260201000000_drop_legacy');" \
  "CREATE TABLE items (id serial PRIMARY KEY, body text);" \
  "INSERT INTO items (body) VALUES ('one'), ('two');" \
  "CREATE VIEW item_bodies AS SELECT body FROM items;" \
  "CREATE MATERIALIZED VIEW item_count AS SELECT count(*) AS n FROM items;" \
  "CREATE TABLE events (id int NOT NULL) PARTITION BY RANGE (id);" \
  "CREATE TABLE events_low PARTITION OF events FOR VALUES FROM (0) TO (1000);" \
  "CREATE SCHEMA extra;" \
  "CREATE TABLE extra.notes (id int);" \
  "GRANT USAGE ON SCHEMA public TO rakazo_app;" \
  "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rakazo_app;" \
  "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rakazo_app;" \
  "REVOKE ALL ON TABLE \"_prisma_migrations\" FROM rakazo_app;" \
  "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rakazo_app;" \
  "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO rakazo_app;"
if [[ $MODE == public-owned ]]; then
  on_db "ALTER SCHEMA public OWNER TO \"$SCHEMA_OWNER\";"
fi

# The update's backup: dump and .meta, through the real backup_db.
backup_db "rakazo-$RUN_STAMP-abc1234" >/dev/null
RESTORE_DUMP="$BACKUPS/rakazo-$RUN_STAMP-abc1234.dump"
RESTORE_META="${RESTORE_DUMP%.dump}.meta"
[[ -s $RESTORE_DUMP ]] || fail "no dump"
for want in '^prisma_migrations 2$' '^deferred 20260201000000_drop_legacy$' '^extension pgcrypto ' \
  '^schema extra ' '^owner r public\.items ' '^owner S public\.items_id_seq ' '^owner v public\.item_bodies ' \
  '^owner m public\.item_count ' '^owner p public\.events ' '^grant public\.items SELECT$' \
  '^seqgrant public\.items_id_seq USAGE$' '^defacl [^ ]+ public r SELECT$' '^defacl [^ ]+ public S USAGE$' \
  '^dbsetting [0-9a-f]+$' '^dbcomment [0-9a-f]+$'; do
  grep -Eq -- "$want" "$RESTORE_META" || fail ".meta has no line matching $want"
done
if [[ $MODE == public-owned ]]; then
  grep -qxF "schema public $SCHEMA_OWNER" "$RESTORE_META" || fail ".meta does not record public's owner"
else
  grep -qxF "schema public pg_database_owner" "$RESTORE_META" || fail ".meta: public is not pg_database_owner's"
fi
grep -q '^grant public\._prisma_migrations ' "$RESTORE_META" && fail "_prisma_migrations grant was revoked"

# A write after the dump, which the restore must lose.
on_db "INSERT INTO \"_prisma_migrations\" VALUES ('3', '20260201000000_drop_legacy', now(), NULL);"

if [[ $MODE == public-owned ]]; then
  # Without the owner set again the check reports public, and only public.
  admin "SELECT format('CREATE DATABASE %I OWNER %I', :'tmp', pg_get_userbyid(datdba)) FROM pg_database WHERE datname = :'db' \gexec"
  pg_sh "$PG_LOAD" "$RUN_STAMP" <"$RESTORE_DUMP" >>"$RUN_LOG" 2>&1
  apply_db_settings
  out=$( (check_restored) 2>&1) && fail "the check passed with public owned by pg_database_owner"
  [[ $out == *"(differing lines: schema 2)"* ]] || fail "unexpected check failure: $out"
  restore_public_owner
  check_restored
  on_postgres "DROP DATABASE \"$TMP_DB\";"
fi

# The rollback's restore end to end: safety dump, temp database, check, swap.
restore_database >/dev/null
printf '%s\n' "${SUMMARY[@]}" | grep -qxF "drop later DROP DATABASE \"$KEEP_DB\";  (Nat, once the restored app is checked; README \"Database restore\")" ||
  fail "the summary does not print the DROP command"
[[ $(on_db "SELECT count(*) FROM \"_prisma_migrations\";") == 2 ]] || fail "the restored database is not the dump's"
[[ $(on_named "$KEEP_DB" "SELECT count(*) FROM \"_prisma_migrations\";") == 3 ]] || fail "the previous database was not kept"
[[ $(on_postgres "SELECT count(*) FROM pg_database WHERE datname = '$TMP_DB';") == 0 ]] || fail "the temp database is still there"
[[ $(on_db "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public';") == \
  "$(sed -n 's/^schema public //p' "$RESTORE_META")" ]] || fail "public's owner differs after the swap"
[[ $(on_db "SELECT count(*) FROM items;") == 2 ]] || fail "items rows were not restored"
[[ $(on_db "SHOW timezone;") == UTC ]] || fail "the database setting was not carried over"
echo "ok $MODE"
