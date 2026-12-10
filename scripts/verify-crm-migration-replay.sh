#!/usr/bin/env bash
#
# crm's Prisma migration chain replays from empty, and the schema it builds is
# the datamodel.
#
# USAGE
#   NEXUS_VERIFY_ADMIN_DATABASE_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/verify-crm-migration-replay.sh
#
# The admin URL needs CREATE DATABASE. Nothing here touches an application
# database: it creates nexus_replay_verify, and two scratch copies of it for the
# negative controls, and leaves them for inspection.
#
# WHY THIS EXISTS
#   Until this slice, `prisma migrate deploy` against an empty database died at
#   20260428120000 with 'relation "DealStakeholder" already exists'. Four later
#   migrations re-created nine tables that 00000000000000_init already creates,
#   plus their indexes and their foreign keys, and one of them re-created
#   FieldPermission in a shape the datamodel does not have at all. Every fresh
#   environment therefore skipped the chain and took the datamodel instead
#   (`prisma db push`), which means nothing checked the migrations against the
#   schema anyone actually ships. That is how the chain stayed broken without
#   anyone noticing: the workaround was silent.
#
# WHAT THIS PROVES
#   1. The chain applies, in order, to an empty database. Every migration, no
#      errors, one `migrate deploy`.
#   2. The database it produces IS the datamodel, with no exceptions.
#      `migrate diff --from-url <that database> --to-schema-datamodel` prints
#      the difference; this script requires it to be EMPTY. Any drift - a column,
#      an index, a default, a type, a table - appears there and fails the run.
#   3. The guards are load-bearing, not decoration. One scratch copy has the
#      guard on DealRoom removed, and its deploy MUST fail with the duplicate
#      that was the original defect. If it succeeds, the guards are doing
#      nothing and this script says so.
#   4. The gate is not a no-op. A second scratch copy has one index statement
#      removed, and the gate against it MUST report a difference. A gate that
#      passes on a tree that has drifted proves nothing.
#
# WHY THERE IS NO EXPECTED DIFFERENCE ANY MORE
#   This gate used to pin one statement, "DROP TABLE \"outbox_messages\"", because
#   20260428200000_add_outbox created a legacy outbox table the datamodel never
#   declared. That table had no writer and no reader - the publisher writes
#   "OutboxMessage" - so the pin was describing dead weight. 20261211180000
#   drops it, and this gate now requires the difference to be empty. A gate with
#   an exception list is a gate that drifts; zero is the number that stays zero.
#
# WHAT IS NOT HERE
#   Nothing is built. This script never compiles a package, so a warm tree
#   cannot make it pass: the only inputs are the migrations, the datamodel and
#   the repo's own Prisma binary, and it refuses to run if that binary is
#   missing rather than falling back to a global one.
#
set -euo pipefail

ADMIN_URL="${NEXUS_VERIFY_ADMIN_DATABASE_URL:-postgresql://postgres@127.0.0.1:5432/postgres}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PRISMA_BIN="${ROOT}/node_modules/.pnpm/prisma@5.22.0/node_modules/prisma/build/index.js"
PRISMA="node ${PRISMA_BIN}"
SCHEMA="services/crm-service/prisma/schema.prisma"
MIGRATIONS="services/crm-service/prisma/migrations"
DB=nexus_replay_verify
DB_NEG_GUARD=nexus_replay_neg_guard
DB_NEG_GATE=nexus_replay_neg_gate

say() { printf '\n=== %s\n' "$*"; }

[ -f "$PRISMA_BIN" ] || { printf 'no Prisma binary at %s; run pnpm install\n' "$PRISMA_BIN" >&2; exit 1; }

say "checking the admin connection"
psql "$ADMIN_URL" -tAc 'SELECT version();' >/dev/null

fresh() {
  local db="$1"
  psql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"${db}\" WITH (FORCE);" >/dev/null
  psql "$ADMIN_URL" -c "CREATE DATABASE \"${db}\";" >/dev/null
}
url_for() { printf '%s/%s' "${ADMIN_URL%/*}" "$1"; }

# Copies the schema and the migrations into a scratch directory so a negative
# control can damage the chain without touching the tree under test.
scratch_tree() {
  local dir="$1"
  rm -rf "$dir"; mkdir -p "$dir"
  cp "$SCHEMA" "$dir/schema.prisma"
  cp -R "$MIGRATIONS" "$dir/migrations"
}

say "replaying the chain onto an empty database"
fresh "$DB"
CRM_DATABASE_URL="$(url_for "$DB")" $PRISMA migrate deploy --schema "$SCHEMA" >/tmp/replay-deploy.log 2>&1 || {
  printf 'migrate deploy failed:\n' >&2
  cat /tmp/replay-deploy.log >&2
  exit 1
}
applied=$(grep -c '^  └─ ' /tmp/replay-deploy.log || true)
printf 'applied %s migrations, no errors\n' "$applied"

say "the schema the chain builds must be the datamodel"
$PRISMA migrate diff --from-url "$(url_for "$DB")" --to-schema-datamodel "$SCHEMA" --script \
  > /tmp/replay-gate.sql 2>/tmp/replay-gate.err || {
  printf 'migrate diff itself failed:\n' >&2
  cat /tmp/replay-gate.err >&2
  exit 1
}

# Prisma prints this comment when there is nothing to migrate. It is the way the
# empty answer looks, so it is stripped rather than pinned: the requirement is an
# empty difference, not a particular sentence describing one.
normalise() {
  grep -v '^[[:space:]]*$' "$1" | grep -v '^-- This is an empty migration\.$' | sed 's/[[:space:]]*$//'
}
# No expected text: the difference must be empty. The file is kept so the check
# below reads the same way it always did.
: > /tmp/replay-expected.sql

if ! diff -u <(normalise /tmp/replay-expected.sql) <(normalise /tmp/replay-gate.sql) >/tmp/replay-gate.diff; then
  printf 'the replayed schema does not match the datamodel. Difference:\n' >&2
  cat /tmp/replay-gate.diff >&2
  printf '\nThere is no allowlist any more: every difference is a failure.\n' >&2
  exit 1
fi
printf 'gate clean: the replayed schema is the datamodel, with no exceptions.\n'
printf 'migrate diff said, in full:\n'
cat /tmp/replay-gate.sql


say "negative control 1: remove a guard and the replay must fail"
scratch_tree /tmp/replay-neg-guard
python3 - /tmp/replay-neg-guard/migrations/20260428120000_account_hierarchy_stakeholders_dealroom/migration.sql <<'PY'
import sys
p = sys.argv[1]
src = open(p).read()
old = 'CREATE TABLE IF NOT EXISTS "DealRoom" ('
assert src.count(old) == 1, f"expected 1 unguarded-able CREATE TABLE, found {src.count(old)}"
open(p, 'w').write(src.replace(old, 'CREATE TABLE "DealRoom" ('))
print("removed the guard on DealRoom")
PY
fresh "$DB_NEG_GUARD"
if CRM_DATABASE_URL="$(url_for "$DB_NEG_GUARD")" $PRISMA migrate deploy \
     --schema /tmp/replay-neg-guard/schema.prisma >/tmp/replay-neg-guard.log 2>&1; then
  printf 'the replay SUCCEEDED with the guard removed, so the guards are not load-bearing\n' >&2
  exit 1
fi
if ! grep -q 'already exists' /tmp/replay-neg-guard.log; then
  printf 'the replay failed, but not with the duplicate this control expects:\n' >&2
  tail -20 /tmp/replay-neg-guard.log >&2
  exit 1
fi
printf 'replay failed as it must: %s\n' "$(grep -m1 'already exists' /tmp/replay-neg-guard.log | sed 's/^[[:space:]]*//')"

say "negative control 2: drop a statement and the gate must see it"
scratch_tree /tmp/replay-neg-gate
python3 - /tmp/replay-neg-gate/migrations/20261211090200_enrichment_provenance/migration.sql <<'PY'
import sys
p = sys.argv[1]
src = open(p).read().splitlines(True)
out, dropped, skip = [], 0, False
for line in src:
    if skip:
        skip = False
        dropped += 1
        continue
    if 'CREATE INDEX IF NOT EXISTS "EnrichmentJob_tenant_entity_created_idx"' in line:
        # the statement is two lines: the CREATE and the ON that continues it
        skip = True
        continue
    out.append(line)
assert dropped == 1, f"expected to drop 1 index statement, dropped {dropped}"
open(p, 'w').write("".join(out))
print("dropped the EnrichmentJob listing index (both lines of the statement)")
PY
fresh "$DB_NEG_GATE"
CRM_DATABASE_URL="$(url_for "$DB_NEG_GATE")" $PRISMA migrate deploy \
  --schema /tmp/replay-neg-gate/schema.prisma >/tmp/replay-neg-gate-deploy.log 2>&1 || {
  printf 'the damaged chain would not deploy at all; that is a different control:\n' >&2
  tail -20 /tmp/replay-neg-gate-deploy.log >&2
  exit 1
}
$PRISMA migrate diff --from-url "$(url_for "$DB_NEG_GATE")" --to-schema-datamodel "$SCHEMA" --script \
  > /tmp/replay-neg-gate.sql 2>/dev/null || true
if diff -q <(normalise /tmp/replay-expected.sql) <(normalise /tmp/replay-neg-gate.sql) >/dev/null; then
  printf 'the gate PASSED on a chain with a missing index, so the gate proves nothing\n' >&2
  exit 1
fi
printf 'gate caught the missing index: %s\n' "$(grep -m1 'Index\|index' /tmp/replay-neg-gate.sql | sed 's/^[[:space:]]*//')"

say "crm migration replay verified"
