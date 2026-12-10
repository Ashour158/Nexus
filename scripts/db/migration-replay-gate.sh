#!/usr/bin/env bash
# The tree-wide replay gate: every service's migration chain must build its own
# database from nothing, and the result must match that service's datamodel.
#
# WHY THIS EXISTS
# The #66 gate checked crm-service. It proved that one chain replayed onto an
# empty database and left it at that, so when twenty-three other chains could
# not build a database at all, nothing noticed. One service deep is not a gate,
# it is a demonstration. This runs the same check for every service that carries
# prisma/migrations, and it is meant to be red: on the day it landed it was red
# for 23 of 33 services, and that is the burndown.
#
# WHAT IT DOES, PER SERVICE
#   1. create an empty database
#   2. `prisma migrate deploy` into it — the same driver scripts/prod/migrate.sh
#      runs on the host, not a hand-rolled psql loop, so a pass here means the
#      deploy path itself works
#   3. `prisma migrate diff --from-url <that db> --to-schema-datamodel <schema>`
#      — a chain that builds a database of the wrong shape is still broken
#   4. drop the database
#
# Three results are possible, and only the first is green:
#   ok               the chain built and the database matches the datamodel
#   chain-conflict   a migration failed to apply; the failing migration and the
#                    database's own error are printed. Sub-classed as
#                    duplicate-baseline when the failing migration is one of two
#                    init migrations, because that is a distinct defect with a
#                    distinct fix (see scripts/db/migration-replay-allowlist.txt)
#   datamodel-drift  the chain built, but the database and the datamodel
#                    disagree; the diff is printed
#
# THE ALLOWLIST
# Known-broken services are named in scripts/db/migration-replay-allowlist.txt,
# one line each, with the class, the failing migration and whether the service
# ships. The gate enforces four rules on it:
#   - a red service with no entry fails the gate (new breakage is never quiet)
#   - an entry whose service now passes fails the gate (the list only shrinks)
#   - an entry whose measured class or failing migration has moved fails the
#     gate (the list cannot describe a world that has changed)
#   - the entry count must match the `# allowlist-count:` header, so growing the
#     list is a visible two-line edit and shrinking it is one
#
# USAGE
#   NEXUS_GATE_ADMIN_URL=postgresql://user:pass@host:5432/postgres \
#     scripts/db/migration-replay-gate.sh
#
#   --only <svc>     run one service (still checks that service's entry)
#   --json           machine-readable result on stdout
#   --no-allowlist   report every red as a failure, ignore the allowlist
#
# ENVIRONMENT
#   NEXUS_GATE_ADMIN_URL  required. A Postgres URL whose role may CREATE and
#                         DROP databases. The gate never touches the database in
#                         the URL itself; it creates a scratch database beside it.
#   NEXUS_GATE_KEEP=1     keep the scratch databases (debugging a failure)
#   NEXUS_PRISMA_BIN      run this prisma binary instead of `pnpm --filter ... exec
#                         prisma`. Exists so the gate can run somewhere the
#                         workspace is not installed; CI uses the pnpm path.
#
# EXIT
#   0  every red is allowlisted and every entry is still red and unchanged
#   1  a red is not allowlisted, an entry is stale, or the list disagrees with
#      the tree
#   2  the gate could not run (no admin URL, no prisma, manifest disagrees)
#
# This script does not migrate anything outside its own scratch databases. It
# needs no compose target and no .env file, so it runs in CI as-is.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/db/migration-manifest.sh
. "$ROOT/scripts/db/migration-manifest.sh"

ALLOWLIST="$ROOT/scripts/db/migration-replay-allowlist.txt"
ONLY=""
JSON=0
USE_ALLOWLIST=1
KEEP="${NEXUS_GATE_KEEP:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY="${2:-}"; shift 2 ;;
    --json) JSON=1; shift ;;
    --no-allowlist) USE_ALLOWLIST=0; shift ;;
    -h|--help) sed -n '2,80p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

log()  { [ "$JSON" -eq 1 ] || printf '%s\n' "$*"; }
ok()   { [ "$JSON" -eq 1 ] || printf '  ok    %s\n' "$*"; }
warn() { [ "$JSON" -eq 1 ] || printf '  warn  %s\n' "$*"; }
bad()  { printf '  FAIL  %s\n' "$*" >&2; }
die()  { printf 'gate: %s\n' "$*" >&2; exit 2; }

# ─── preconditions ──────────────────────────────────────────────────────────
[ -n "${NEXUS_GATE_ADMIN_URL:-}" ] || die "NEXUS_GATE_ADMIN_URL is not set.
       The gate needs a Postgres it may create and drop databases in, for example
         NEXUS_GATE_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres
       Without one this check cannot run, and a check that silently skips is a
       defect, so it stops here instead."

# prisma prints an "Update available" banner to stderr when it can reach the
# network. It is not a statement and it must never be read as one; this is belt
# to the braces of the positive statement predicate below.
export PRISMA_HIDE_UPDATE_MESSAGE=1

command -v psql >/dev/null 2>&1 || die "psql is not on PATH; the gate creates and drops its scratch databases with it"

if [ -n "${NEXUS_PRISMA_BIN:-}" ]; then
  [ -x "$NEXUS_PRISMA_BIN" ] || die "NEXUS_PRISMA_BIN=$NEXUS_PRISMA_BIN is not executable"
else
  command -v pnpm >/dev/null 2>&1 || die "neither NEXUS_PRISMA_BIN nor pnpm is available, so there is no prisma CLI to run"
fi

manifest_verify || die "the migration manifest and the tree disagree; fix that first (see the message above)"

# ─── allowlist ──────────────────────────────────────────────────────────────
# service|class|failing-migration|ships|why
declare -A AL_CLASS AL_FAIL AL_SHIPS AL_WHY
AL_COUNT=0
AL_DECLARED=""

load_allowlist() {
  [ -f "$ALLOWLIST" ] || die "no allowlist at $ALLOWLIST"
  local line svc cls fail ships why
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '#'*'allowlist-count:'*)
        AL_DECLARED="$(printf '%s' "$line" | sed 's/.*allowlist-count:[[:space:]]*//' | tr -dc '0-9')"
        continue ;;
      ''|'#'*) continue ;;
    esac
    IFS='|' read -r svc cls fail ships why <<<"$line"
    svc="$(printf '%s' "$svc" | tr -d '[:space:]')"
    cls="$(printf '%s' "$cls" | tr -d '[:space:]')"
    fail="$(printf '%s' "$fail" | tr -d '[:space:]')"
    ships="$(printf '%s' "$ships" | tr -d '[:space:]')"
    [ -n "$svc" ] || continue
    AL_CLASS[$svc]="$cls"
    AL_FAIL[$svc]="$fail"
    AL_SHIPS[$svc]="$ships"
    AL_WHY[$svc]="$(printf '%s' "$why" | sed 's/^[[:space:]]*//')"
    AL_COUNT=$((AL_COUNT + 1))
  done < "$ALLOWLIST"
}

[ "$USE_ALLOWLIST" -eq 1 ] && load_allowlist

# ─── url helpers ────────────────────────────────────────────────────────────
# Swap the database name in the admin URL for a scratch one, keeping any query
# string (sslmode and friends) intact.
scratch_url() {
  local db="$1" base qs prefix
  case "$NEXUS_GATE_ADMIN_URL" in
    *\?*) base="${NEXUS_GATE_ADMIN_URL%%\?*}"; qs="?${NEXUS_GATE_ADMIN_URL#*\?}" ;;
    *)    base="$NEXUS_GATE_ADMIN_URL"; qs="" ;;
  esac
  case "$base" in
    */*) prefix="${base%/*}" ;;
    *)   die "NEXUS_GATE_ADMIN_URL has no database path: $NEXUS_GATE_ADMIN_URL" ;;
  esac
  printf '%s/%s%s\n' "$prefix" "$db" "$qs"
}

psql_admin() { psql "$NEXUS_GATE_ADMIN_URL" -v ON_ERROR_STOP=1 -q -A -t "$@"; }

scratch_name() {
  # Postgres identifiers cap at 63 bytes; keep it short and collision-free.
  printf 'gate_%s_%s' "$(printf '%s' "$1" | tr -d '-' | cut -c1-40)" "$$"
}

drop_scratch() {
  local db="$1"
  [ "$KEEP" = "1" ] && { warn "kept scratch database $db (NEXUS_GATE_KEEP=1)"; return 0; }
  psql_admin -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1 || true
}

# ─── per-service replay ─────────────────────────────────────────────────────
run_prisma() {
  local svc="$1"; shift
  if [ -n "${NEXUS_PRISMA_BIN:-}" ]; then
    "$NEXUS_PRISMA_BIN" "$@"
  else
    ( cd "$ROOT" && pnpm --filter "@nexus/$svc" exec prisma "$@" )
  fi
}

# The failing statement re-creates an object an earlier migration in the same
# chain already created: the baseline absorbed a later migration's content, so
# the later migration is superseded and goes. Distinct from a general conflict
# because the fix is a deletion, not an edit.
earlier_made() {
  local svc="$1" failing="$2" err="$3" obj d
  obj="$(printf '%s' "$err" | sed -n 's/^column "\([^"]*\)" of relation.*/\1/p' | head -n1)"
  [ -n "$obj" ] || obj="$(printf '%s' "$err" | sed -n 's/.*"\([^"]*\)".*/\1/p' | head -n1)"
  [ -n "$obj" ] || return 1
  for d in $(ls -d "$ROOT/services/$svc/prisma/migrations/"*/ 2>/dev/null | LC_ALL=C sort); do
    [ "$(basename "$d")" = "$failing" ] && break
    grep -qE "(CREATE TABLE|CREATE TYPE|ADD COLUMN|CREATE (UNIQUE )?INDEX)[^;]*\"$obj\"" "$d/migration.sql" 2>/dev/null && return 0
  done
  return 1
}

# Sets: RESULT (ok|chain-conflict|datamodel-drift), CLASS, FAILING, DETAIL
measure() {
  local svc="$1" schema var db url out stmts inits db_err
  schema="$ROOT/services/$svc/prisma/schema.prisma"
  var="$(manifest_datasource_var "$svc")"
  RESULT=""; CLASS=""; FAILING=""; DETAIL=""

  if [ ! -d "$ROOT/services/$svc/prisma/migrations" ]; then
    RESULT="skip"; DETAIL="no prisma/migrations"; return 0
  fi
  [ -n "$var" ] || { RESULT="chain-conflict"; CLASS="no-datasource"; FAILING="-"; DETAIL="$svc/prisma/schema.prisma declares no url = env(...)"; return 0; }

  db="$(scratch_name "$svc")"
  url="$(scratch_url "$db")"
  psql_admin -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1 || true
  if ! psql_admin -c "CREATE DATABASE \"$db\"" >/dev/null 2>&1; then
    RESULT="chain-conflict"; CLASS="gate-error"; FAILING="-"
    DETAIL="could not create scratch database $db on the admin URL"
    return 0
  fi

  # 1. the real driver
  out="$( { if [ -n "${NEXUS_PRISMA_BIN:-}" ]; then
              env "$var=$url" "$NEXUS_PRISMA_BIN" migrate deploy --schema "$schema"
            else
              ( cd "$ROOT" && env "$var=$url" pnpm --filter "@nexus/$svc" exec prisma migrate deploy --schema "$schema" )
            fi
          } 2>&1 )" || {
    FAILING="$(printf '%s\n' "$out" | sed -n 's/.*Migration name:[[:space:]]*\([^[:space:]]*\).*/\1/p' | head -n1)"
    [ -n "$FAILING" ] || FAILING="unparsed"
    # The database's own words, not prisma's boilerplate: a failure that renders
    # as a link is the defect family this whole tree keeps producing.
    db_err="$(printf '%s\n' "$out" | sed -n 's/^ERROR:[[:space:]]*//p' | head -n1)"
    [ -n "$db_err" ] || db_err="$(printf '%s\n' "$out" | grep -iE 'error' | head -n1 | cut -c1-160)"
    DETAIL="$db_err"
    RESULT="chain-conflict"
    # Two init migrations in one chain, and the one that failed is an init: a
    # stale baseline sitting beside the canonical one. That is its own class
    # because it has its own fix (delete the stale file), and it is the class
    # 17 of the 23 known-red services are in.
    inits="$(find "$ROOT/services/$svc/prisma/migrations" -maxdepth 1 -type d -name '*init*' 2>/dev/null | wc -l | tr -d ' ')"
    if [ "$FAILING" != "unparsed" ] && [ "${inits:-0}" -ge 2 ] \
       && printf '%s\n' "$FAILING" | grep -q 'init' ; then
      CLASS="duplicate-baseline"
    elif earlier_made "$svc" "$FAILING" "$db_err"; then
      CLASS="superseded-migration"
    else
      CLASS="chain-conflict"
    fi
    drop_scratch "$db"
    return 0
  }

  # 2. does the database the chain built match the datamodel?
  out="$( { if [ -n "${NEXUS_PRISMA_BIN:-}" ]; then
              "$NEXUS_PRISMA_BIN" migrate diff --from-url "$url" --to-schema-datamodel "$schema" --script
            else
              ( cd "$ROOT" && pnpm --filter "@nexus/$svc" exec prisma migrate diff \
                  --from-url "$url" --to-schema-datamodel "$schema" --script )
            fi
          } 2>&1 )" || {
    RESULT="datamodel-drift"; CLASS="gate-error"; FAILING="-"
    DETAIL="prisma migrate diff failed: $(printf '%s\n' "$out" | head -n2 | tr '\n' ' ' | cut -c1-160)"
    drop_scratch "$db"
    return 0
  }

  # A positive predicate, not a negative one: a line counts as a statement only if
  # it starts with a DDL verb. The old filter dropped comments and blank lines and
  # called everything else a statement, so prisma's "Update available" banner -
  # printed only where there is network, which is to say in CI and not on a
  # sandbox - turned eight green services into "drift with 0 statements".
  stmts="$(printf '%s\n' "$out" | grep -E '^[[:space:]]*(ALTER|CREATE|DROP|COMMENT)[[:space:]]' || true)"
  if [ -n "$stmts" ]; then
    RESULT="datamodel-drift"; CLASS="datamodel-drift"; FAILING="-"
    DETAIL="$(printf '%s\n' "$stmts" | grep -cE '^[[:space:]]*(ALTER|CREATE|DROP|COMMENT)[[:space:]]') statement(s): $(printf '%s\n' "$stmts" | head -n3 | tr '\n' ' ' | cut -c1-200)"
  else
    RESULT="ok"
  fi

  drop_scratch "$db"
  return 0
}

# ─── run ────────────────────────────────────────────────────────────────────
SERVICES="$(manifest_services_all)"
[ -n "$ONLY" ] && SERVICES="$ONLY"

declare -a ROWS=()
FAILS=0
GREENS=0
ALLOWED=0
SKIPPED=0
JSON_ROWS=""

ships_for() {
  local svc="$1" entry
  for entry in "${NOT_IN_STACK[@]}"; do
    if [ "${entry%%:*}" = "$svc" ]; then printf 'not-in-stack'; return 0; fi
  done
  printf 'in-stack'
}

log ""
log "Migration replay gate — $(printf '%s' "$SERVICES" | wc -w | tr -d ' ') service(s), $(date -u +%Y-%m-%dT%H:%M:%SZ)"
log "admin: $(printf '%s' "$NEXUS_GATE_ADMIN_URL" | sed 's#//[^@/]*@#//***@#')"
log ""

for svc in $SERVICES; do
  ships="$(ships_for "$svc")"

  # A service the manifest excludes from the stack is not deployed, so it cannot
  # break a fresh host and an allowlist entry for it would describe a problem
  # nobody is going to fix. Skip it with the reason printed rather than measure
  # it: a printed skip is a decision, a silence is not, and an entry for a
  # service that is not deployed makes the remaining number mean less than it
  # says. The integrity check below refuses such an entry outright.
  if [ "$ships" = "not-in-stack" ]; then
    SKIPPED=$((SKIPPED + 1))
    log "$(printf '%-22s %-13s %-16s %-26s %s' "$svc" "$ships" "skip" "-" "-")  not in the stack: excluded by NOT_IN_STACK in scripts/db/migration-manifest.sh, so a fresh host never builds it"
    continue
  fi

  measure "$svc"
  line="$(printf '%-22s %-13s %-16s %-26s %s' "$svc" "$ships" "$RESULT" "${CLASS:--}" "${FAILING:--}")"

  case "$RESULT" in
    skip) SKIPPED=$((SKIPPED + 1)); log "$line  $DETAIL"; continue ;;
  esac

  if [ "$RESULT" = "ok" ]; then
    if [ "$USE_ALLOWLIST" -eq 1 ] && [ -n "${AL_CLASS[$svc]:-}" ]; then
      bad "$svc now replays clean, but the allowlist still names it (${AL_CLASS[$svc]} ${AL_FAIL[$svc]}). Remove the entry and drop the count by one — the list only shrinks."
      FAILS=$((FAILS + 1))
    else
      GREENS=$((GREENS + 1))
      log "$line"
    fi
  else
    if [ "$USE_ALLOWLIST" -eq 0 ] || [ -z "${AL_CLASS[$svc]:-}" ]; then
      bad "$svc: $RESULT ($CLASS${FAILING:+ at $FAILING}) — not in the allowlist. $DETAIL"
      FAILS=$((FAILS + 1))
    elif [ "${AL_CLASS[$svc]}" != "$CLASS" ] || [ "${AL_FAIL[$svc]}" != "$FAILING" ]; then
      bad "$svc: the allowlist says ${AL_CLASS[$svc]} at ${AL_FAIL[$svc]}, the gate measured $CLASS at $FAILING. Update the entry to match reality — an entry that describes last week's failure is how a burndown stops moving."
      FAILS=$((FAILS + 1))
    elif [ "${AL_SHIPS[$svc]}" != "$ships" ]; then
      bad "$svc: the allowlist says ships=$ships, the manifest says ${AL_SHIPS[$svc]}. One of them is stale."
      FAILS=$((FAILS + 1))
    else
      ALLOWED=$((ALLOWED + 1))
      log "$line  allowlisted: ${AL_WHY[$svc]:-}"
    fi
  fi

  JSON_ROWS="${JSON_ROWS}$(printf '{"service":"%s","ships":"%s","result":"%s","class":"%s","failing":"%s"}' \
    "$svc" "$ships" "$RESULT" "${CLASS:--}" "${FAILING:--}"),"
done

# ─── allowlist integrity ────────────────────────────────────────────────────
if [ "$USE_ALLOWLIST" -eq 1 ] && [ -z "$ONLY" ]; then
  if [ -n "$AL_DECLARED" ] && [ "$AL_DECLARED" != "$AL_COUNT" ]; then
    bad "the allowlist header says $AL_DECLARED entries and the file has $AL_COUNT. Growing this list is meant to be a two-line edit that a reviewer sees."
    FAILS=$((FAILS + 1))
  fi
  for svc in "${!AL_CLASS[@]}"; do
    if ! printf '%s\n' "$(manifest_services_all)" | grep -qx "$svc"; then
      bad "the allowlist names $svc, which has no schema in the tree."
      FAILS=$((FAILS + 1))
    elif [ "$(ships_for "$svc")" = "not-in-stack" ]; then
      bad "the allowlist names $svc, which NOT_IN_STACK excludes from the stack. A service a fresh host never builds is not a burndown item; remove the entry."
      FAILS=$((FAILS + 1))
    fi
  done
fi

log ""
log "  green: $GREENS   allowlisted: $ALLOWED   skipped: $SKIPPED   failing: $FAILS"
if [ "$USE_ALLOWLIST" -eq 1 ]; then
  log "  allowlist: $AL_COUNT entr(y|ies) in scripts/db/migration-replay-allowlist.txt"
fi

if [ "$JSON" -eq 1 ]; then
  printf '{"green":%s,"allowlisted":%s,"skipped":%s,"failing":%s,"rows":[%s]}\n' \
    "$GREENS" "$ALLOWED" "$SKIPPED" "$FAILS" "${JSON_ROWS%,}"
fi

[ "$FAILS" -eq 0 ] || exit 1
exit 0
