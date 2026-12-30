#!/usr/bin/env bash
# Shared helpers for Nexus production operations.
#
# Sourced by scripts/prod/*.sh. Never executed directly.
#
# Everything here assumes the documented production topology: a host running
# Docker Compose with both compose files and the `prod` profile, and a runtime
# dotenv that lives OUTSIDE the repository (default /etc/nexus/prod.env).

# ─── Output ──────────────────────────────────────────────────────────────────
_nexus_ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log()  { printf '[%s] %s\n'        "$(_nexus_ts)" "$*" >&2; }
step() { printf '\n[%s] == %s\n'   "$(_nexus_ts)" "$*" >&2; }
ok()   { printf '[%s]   ok   %s\n' "$(_nexus_ts)" "$*" >&2; }
warn() { printf '[%s]  warn  %s\n' "$(_nexus_ts)" "$*" >&2; }
# Prints FAIL and returns 0 by design: this is a message, not a failure. A caller
# that means it must follow with return 1, on_failure or die, and nothing in the
# output tells you whether it did.
fail() { printf '[%s]  FAIL  %s\n' "$(_nexus_ts)" "$*" >&2; }
die()  { printf '[%s] ERROR  %s\n' "$(_nexus_ts)" "$*" >&2; exit "${2:-1}"; }

# ─── Paths and compose invocation ────────────────────────────────────────────
# NEXUS_ENV_FILE is the decrypted runtime dotenv. It must never live inside the
# repository; sops-decrypt.sh enforces the same rule.
NEXUS_ENV_FILE="${NEXUS_ENV_FILE:-/etc/nexus/prod.env}"
NEXUS_COMPOSE_PROFILE="${NEXUS_COMPOSE_PROFILE:-prod}"
NEXUS_LOG_DIR="${NEXUS_LOG_DIR:-/var/log/nexus}"

nexus_repo_root() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  git -C "$here" rev-parse --show-toplevel 2>/dev/null && return 0
  (cd "$here/../.." && pwd)
}

nexus_cd_repo() {
  local root
  root="$(nexus_repo_root)"
  cd "$root" || die "cannot enter repository root: $root"
}

# Which kind of target this is (see scripts/prod/target.sh). Sourced here so every
# script gets the same answer and nothing hardcodes compose file names.
# shellcheck source=scripts/prod/target.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/target.sh"

# Single definition of how compose is invoked. Every script goes through this so
# the compose file set, `--profile prod` and the runtime env file cannot drift.
# The tenant-isolation posture this host declares.
#
# The dotenv is where an operator declares it, and it must be what runs: on
# 2026-12-14 a host whose dotenv said "policies" deployed with "off", because the
# deploy read the shell environment only, and it installed no policies while
# printing a warning. The environment stays as the fallback for hosts that set it
# in a unit file instead of the dotenv, which is how the cold start gate runs.
resolve_posture() {
  local from_dotenv from_env
  from_dotenv="$(dotenv_value NEXUS_RLS_POSTURE "$NEXUS_ENV_FILE" 2>/dev/null || true)"
  from_env="${NEXUS_RLS_POSTURE:-}"
  if [ -n "$from_dotenv" ]; then printf '%s' "$from_dotenv"
  elif [ -n "$from_env" ]; then printf '%s' "$from_env"
  else printf 'off'; fi
}

# Resolve after --env-file parsing, including in deploy subprocesses. Default to
# one instance. Refuse invalid values rather than silently collapsing a cluster.
crm_replica_count() {
  local count
  count="$(dotenv_value NEXUS_CRM_REPLICAS "$NEXUS_ENV_FILE")" || return 1
  case "${count:-1}" in
    1) printf 1 ;;
    3)
      [[ "$NEXUS_TARGET_KIND" == vps ]] || { fail "CRM scaling requires the VPS compose target"; return 1; }
      printf 3 ;;
    *) fail "NEXUS_CRM_REPLICAS must be 1 or 3"; return 1 ;;
  esac
}

nexus_compose() {
  local count
  local -a files=("${NEXUS_TARGET_COMPOSE_FILES[@]}")
  count="$(crm_replica_count)" || return 1
  if [[ "$count" == 3 ]]; then files+=(-f docker-compose.crm-scale.yml); fi
  docker compose \
    "${files[@]}" \
    --env-file "$NEXUS_ENV_FILE" \
    --profile "$NEXUS_COMPOSE_PROFILE" \
    "$@"
}

# Same, for the places that must run compose without the env file existing yet
# (the first preflight on a bare host).
nexus_compose_noenv() {
  docker compose "${NEXUS_TARGET_COMPOSE_FILES[@]}" --profile "$NEXUS_COMPOSE_PROFILE" "$@"
}

require_cmd() {
  local c="$1" hint="${2:-}"
  command -v "$c" >/dev/null 2>&1 && return 0
  if [ -n "$hint" ]; then
    die "missing required command '$c' — $hint"
  fi
  die "missing required command '$c'"
}

# ─── Values ──────────────────────────────────────────────────────────────────
# `unset` is in the list because the compose files use it as the default for a
# credential that has no safe default, which makes it the value most likely to be
# copied out of a compose file into a dotenv. A guard that accepts it hands the
# role a password nobody chose.
is_placeholder() {
  case "${1:-}" in
    ""|unset|UNSET|CHANGE_ME*|REPLACE_ME*|REPLACE_WITH*|REPLACE_*|TODO*|TBD*|*example.com*|*yourcompany*|git-sha-required|release-tag-required|203.0.113.*)
      return 0 ;;
    *) return 1 ;;
  esac
}

# Read one key out of a dotenv file without sourcing it (no code execution, no
# leaking of unrelated values). Later duplicates win, matching compose.
dotenv_value() {
  local name="$1" file="$2"
  [ -f "$file" ] || return 0
  sed -n "s/^${name}=//p" "$file" | tail -n 1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# Reject image tags that could break out of a shell or a compose variable.
assert_safe_tag() {
  local tag="${1:-}"
  [ -n "$tag" ] || die "image tag is empty"
  case "$tag" in
    *[!A-Za-z0-9._-]*) die "refusing unsafe image tag: $tag" ;;
  esac
}

# Rewrite a connection URL to the owning role. The application connects as
# POSTGRES_APP_USER (not a superuser, not a table owner) so row-level security
# applies to it; migrations must run as the owner, which is POSTGRES_USER.
# Built with parameter expansion so passwords containing sed metacharacters
# survive unchanged.
nexus_owner_url() {
  local url="$1" user pass rest
  [ -n "$url" ] || die "nexus_owner_url was called with an empty URL, so there is no owner URL to build"
  user="$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE")"; user="${user:-nexus}"
  pass="$(dotenv_value POSTGRES_PASSWORD "$NEXUS_ENV_FILE")"
  # A URL with no password is still a URL, so this used to reach the container and
  # come back as a Prisma connection error blamed on the migration. Refuse here,
  # where the missing setting can be named.
  [ -n "$pass" ] || die "POSTGRES_PASSWORD is not set in $NEXUS_ENV_FILE, so the owner URL would carry no password and the migration would fail inside the container as a connection error"
  rest="${url#*://}"
  rest="${rest#*@}"
  printf '%s://%s:%s@%s' "${url%%://*}" "$user" "$pass" "$rest"
}

# One owner connection URL per distinct Nexus database, addressed the way a
# process ON THE HOST reaches Postgres. The compose service names (postgres,
# pgbouncer) do not resolve from the host, and pgbouncer must not be used for
# DDL or dumps anyway, so this uses the loopback publish from
# docker-compose.prod.yml. On a managed target, set NEXUS_TARGET_DB_HOST/PORT.
#
# Returns non-zero and prints nothing when the configuration cannot be read, or
# when the parse does not account for every database the configuration contains.
# A caller has to be able to tell "there are no databases" from "I could not
# ask", and from "I found some of them": the deploy's tenant-isolation step
# installs policies on exactly the URLs printed here, so a short list is a
# partial install that still reports success.
nexus_owner_db_urls() {
  local db user pass host port config_json names text_names
  user="$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE")"; user="${user:-nexus}"
  pass="$(dotenv_value POSTGRES_PASSWORD "$NEXUS_ENV_FILE")"
  # Same defect as nexus_owner_url, one function over: a URL with no password
  # still looks like a URL. Refuse before asking compose, so the message names
  # the missing setting instead of a later connection error.
  [ -n "$pass" ] || die "POSTGRES_PASSWORD is not set in $NEXUS_ENV_FILE, so the owner URLs would carry no password and every caller would fail later with a connection error"
  host="${NEXUS_TARGET_DB_HOST:-127.0.0.1}"
  port="${NEXUS_TARGET_DB_PORT:-$(dotenv_value NEXUS_PG_HOST_PORT "$NEXUS_ENV_FILE")}"
  port="${port:-5432}"

  config_json="$(nexus_compose config --format json 2>/dev/null)" || {
    fail "cannot read the compose configuration, so the set of databases is unknown"
    return 1
  }
  if [ -z "$config_json" ]; then
    fail "the compose configuration came back empty, so the set of databases is unknown"
    return 1
  fi

  # Parsed rather than grepped, and with no assumption about the name: the
  # earlier version kept only names matching ^nexus and truncated at any
  # character outside [A-Za-z0-9_], so a database named anything else, or one
  # with a dash or a dot in it, disappeared without a word while the count
  # stayed above zero and every check downstream passed.
  names="$(printf '%s' "$config_json" \
    | jq -r '.. | strings | select(test("postgresql://.*/[^?\"[:space:]]+")) | capture("postgresql://.*/(?<db>[^?\"[:space:]]+)").db' 2>/dev/null \
    | sort -u)"
  if [ -z "$names" ]; then
    fail "the compose configuration contains no postgres URL, so the set of databases is unknown"
    return 1
  fi

  # Two independent readings of the same document have to agree before anything
  # is installed. The first is the parsed one above; the second is a plain text
  # scan, which is what the old code did. A name in the text scan that the parse
  # did not produce means the parse lost a database.
  #
  # The scan anchors on "://" and not on "@". Anchoring on the credential meant a
  # credential-less URL - postgresql://pgbouncer:6432/nexus, which is valid and is
  # what KC_DB_URL in docker-compose.yml carries - did not match the substitution
  # at all, so the whole URL was compared as if it were a database name and the
  # gate refused the deploy. Anchored on "://" it strips user:pass@host:port and
  # host:port alike, and a URL with no path still fails to match, which is what
  # keeps the cross-check fail-closed.
  text_names="$(printf '%s' "$config_json" \
    | grep -oE 'postgresql://[^"[:space:]]+' \
    | sed -E -e 's#^[A-Za-z0-9+.-]*://##' -e 's#^.*@##' -e 's#^[^/]*/##' -e 's#[/?].*##' | sort -u)"
  while IFS= read -r db; do
    [ -n "$db" ] || continue
    # Here-strings, not pipes: grep -q exits at the first match, the writer gets
    # EPIPE, and with pipefail that makes a MATCHING check look like a failure on
    # any document larger than the pipe buffer.
    grep -Fxq -- "$db" <<< "$names" || {
      fail "the compose configuration mentions database '$db' but the parse did not return it"
      fail "refusing to install on a partial list: this deploy would report success on an estate it did not cover"
      return 1
    }
  done <<< "$text_names"

  # The base database is not a service's database. POSTGRES_DB is the cluster's
  # default database, it holds none of the services' tables, and the tenant
  # posture has nothing to install there: 20261210120000_tenant_isolation_rls.sql
  # refuses to run where it would create no policy, and it is right to refuse.
  # Under role-only that migration is not installed (it is INSTALL_COMMON), so
  # the base database passed unnoticed; under policies it stops the deploy on the
  # first database in the list, before any service starts. The list was wrong,
  # not the guard.
  #
  # The exclusion is by identity, not by emptiness: only the database POSTGRES_DB
  # names, and only when no service's datasource URL points at it. A service
  # database that happens to be empty still reaches the posture and still meets
  # the guard, which is the case the guard exists for.
  local base_db service_dbs
  # POSTGRES_DB is where the cluster's default database is declared, and it lives
  # in the compose document's postgres service, not necessarily in the dotenv: the
  # cold start gate's runtime dotenv is generated by secrets-init and carries no
  # POSTGRES_DB at all, which is why reading only the file left the base database
  # in the list and the policies gate failed a second time on exactly that. Read
  # the file first, then the document, and accept either shape compose may emit
  # for an environment block (mapping or "KEY=value" list).
  base_db="$(dotenv_value POSTGRES_DB "$NEXUS_ENV_FILE")"
  if [ -z "$base_db" ]; then
    base_db="$(printf '%s' "$config_json" | jq -r '
      (.services.postgres.environment // {})
      | if type == "object" then (.POSTGRES_DB // "")
        else (map(select(type == "string" and startswith("POSTGRES_DB="))) | first // "" | sub("^POSTGRES_DB="; ""))
        end' 2>/dev/null || true)"
  fi
  # "A service's datasource URL names it" is read from the same two places the
  # name itself is: the compose document, where the services declare their
  # *_DATABASE_URL, and the dotenv, which carries them at runtime. Reading only
  # the dotenv made the rule depend on a file the check was not parsing: in this
  # harness the service URLs are in the document and the dotenv has none, so a
  # service database named like the base database would have been dropped.
  # Only *_DATABASE_URL keys count. Keycloak's KC_DB_URL points at the base
  # database on purpose, and treating that as a service's database would put the
  # base database back in the list.
  service_dbs="$(
    { printf '%s' "$config_json" | jq -r '
        (.services // {}) | to_entries[] | (.value.environment // {})
        | if type == "object" then
            to_entries[] | select((.key | endswith("_DATABASE_URL")) and (.value | type == "string")) | .value
          else
            .[] | select(type == "string" and test("^[A-Za-z0-9_]+_DATABASE_URL="))
          end' 2>/dev/null || true
      grep -E '^[A-Za-z0-9_]+_DATABASE_URL=' "$NEXUS_ENV_FILE" 2>/dev/null | sed -E 's#^[^=]+=##' || true
    } | sed -E -e 's#^[A-Za-z0-9+.-]*://##' -e 's#^.*@##' -e 's#^[^/]*/##' -e 's#[/?].*##' \
      | grep -v '^$' | sort -u || true
  )"

  while IFS= read -r db; do
    [ -n "$db" ] || continue
    # And the other direction: a name this script produced that appears nowhere
    # in the configuration is a name it invented, which is worse than a missing one.
    grep -Fq -- "$db" <<< "$config_json" || {
      fail "parsed database '$db' does not appear in the compose configuration"
      return 1
    }
    if [ -n "$base_db" ] && [ "$db" = "$base_db" ] && ! grep -Fxq -- "$db" <<< "$service_dbs"; then
      log "  skipping database '$db': it is POSTGRES_DB, the cluster's default database, and no service's datasource URL names it, so the tenant posture has nothing to install there"
      continue
    fi
    printf 'postgresql://%s:%s@%s:%s/%s\n' "$user" "$pass" "$host" "$port" "$db"
  done <<< "$names"
}

# ─── Migration services and their datasource variable ───────────────────────
# One list, shared by scripts/prod/preflight.sh and scripts/prod/secrets-init.sh,
# so the file a host is built with and the file the deploy demands cannot
# disagree about which services exist.
#
# The filter is the migration manifest's, not the filesystem's: the three
# decommissioned directories under services/ still carry prisma/migrations and
# are not in either compose file, so a check that walked the tree asked for
# datasource URLs for databases no deploy creates.
#
# Prints one line per service: "<service> <DATASOURCE_VARIABLE>".
nexus_migration_service_vars() {
  local root="${1:-$PWD}" d svc var
  if [ ! -f "$root/scripts/db/migration-manifest.sh" ]; then
    fail "the migration manifest is missing from $root/scripts/db, so the set of services to migrate is unknown"
    return 1
  fi
  # shellcheck source=scripts/db/migration-manifest.sh
  . "$root/scripts/db/migration-manifest.sh"
  for d in "$root"/services/*/prisma/migrations; do
    [ -d "$d" ] || continue
    svc="$(basename "$(dirname "$(dirname "$d")")")"
    if manifest_reason_for_skip "$svc" >/dev/null 2>&1; then
      continue
    fi
    var="$(sed -n 's/^[[:space:]]*url[[:space:]]*=[[:space:]]*env("\([A-Z0-9_]*\)").*/\1/p' \
      "$root/services/$svc/prisma/schema.prisma" 2>/dev/null | head -n1)"
    [ -n "$var" ] || continue
    printf '%s %s\n' "$svc" "$var"
  done
}

# The database a service's datasource variable connects to, read from the compose
# files the deploy uses (a later file wins). Returns non-zero when it cannot be
# resolved, so a caller can fail loudly instead of writing a URL that points at a
# database nobody created. Callers run from the repo root.
#
# Some services declare their own prefixed variable in compose and some use the
# plain DATABASE_URL of their own block, so the service name is required for the
# fallback: reading a bare DATABASE_URL without the block around it would pick up
# another service's database.
nexus_db_name_for_var() {
  local var="$1" svc="${2:-}" f found db="" block
  for f in docker-compose.yml docker-compose.prod.yml; do
    [ -f "$f" ] || continue
    found="$(sed -n "s/^[[:space:]]*${var}:[[:space:]]*postgresql:\/\/[^[:space:]]*\/\([A-Za-z0-9_]*\).*/\1/p" "$f" | tail -n1)"
    [ -n "$found" ] && db="$found"
  done
  if [ -z "$db" ] && [ -n "$svc" ]; then
    for f in docker-compose.yml docker-compose.prod.yml; do
      [ -f "$f" ] || continue
      block="$(awk -v svc="$svc" '
        $0 ~ "^  " svc ":$" { inb = 1; next }
        inb && /^  [A-Za-z0-9_.-]+:$/ { inb = 0 }
        inb && /^[[:space:]]*DATABASE_URL:/ { print; exit }
      ' "$f")"
      [ -n "$block" ] || continue
      found="$(printf '%s\n' "$block" | sed -n 's/.*postgresql:\/\/[^[:space:]]*\/\([A-Za-z0-9_]*\).*/\1/p' | tail -n1)"
      [ -n "$found" ] && db="$found"
    done
  fi
  [ -n "$db" ] || return 1
  printf '%s\n' "$db"
}

# ─── Runtime settings ───────────────────────────────────────────────────────
# Operational paths and endpoints live in the runtime dotenv, not in the
# scripts. Read the handful we need without sourcing the file (sourcing would
# execute it and export every secret into the environment of every child).
nexus_load_runtime_settings() {
  [ -f "$NEXUS_ENV_FILE" ] || return 0
  local v
  v="$(dotenv_value BACKUP_LOCAL_DIR "$NEXUS_ENV_FILE")"; [ -n "$v" ] && BACKUP_LOCAL_DIR="$v"
  v="$(dotenv_value PG_SNAPSHOT_DIR "$NEXUS_ENV_FILE")"; [ -n "$v" ] && PG_SNAPSHOT_DIR="$v"
  v="$(dotenv_value RESTORE_DRILL_REPORT_DIR "$NEXUS_ENV_FILE")"; [ -n "$v" ] && RESTORE_DRILL_REPORT_DIR="$v"
  v="$(dotenv_value ALERT_WEBHOOK_URL "$NEXUS_ENV_FILE")"; [ -n "$v" ] && ALERT_WEBHOOK_URL="$v"
  v="$(dotenv_value ALERTMANAGER_URL "$NEXUS_ENV_FILE")"; [ -n "$v" ] && ALERTMANAGER_URL="$v"
  v="$(dotenv_value NEXUS_ALERTMANAGER_CONFIG "$NEXUS_ENV_FILE")"; [ -n "$v" ] && NEXUS_ALERTMANAGER_CONFIG="$v"
  export BACKUP_LOCAL_DIR PG_SNAPSHOT_DIR RESTORE_DRILL_REPORT_DIR ALERT_WEBHOOK_URL ALERTMANAGER_URL NEXUS_ALERTMANAGER_CONFIG
  return 0
}

# ─── Locking ─────────────────────────────────────────────────────────────────
# A deploy and a rollback must never interleave. flock on a fixed path.
NEXUS_DEPLOY_LOCK="${NEXUS_DEPLOY_LOCK:-/var/lock/nexus-deploy.lock}"

nexus_lock() {
  local lock="${1:-$NEXUS_DEPLOY_LOCK}"
  mkdir -p "$(dirname "$lock")" 2>/dev/null || true
  exec 9>"$lock" || die "cannot open lock file $lock (run as root or set NEXUS_DEPLOY_LOCK)"
  flock -n 9 || die "another deploy or rollback is running (lock: $lock). Refusing to run two at once."
}

# ─── Evidence ────────────────────────────────────────────────────────────────
nexus_evidence_dir() {
  mkdir -p "$NEXUS_LOG_DIR" 2>/dev/null || die "cannot create evidence dir $NEXUS_LOG_DIR"
  printf '%s\n' "$NEXUS_LOG_DIR"
}

# Match integration-service deriveAes256Key, including legacy literal keys.
# 32 bytes encode to 43 data characters. The runtime accepts omitted padding.
valid_integration_key() {
  local LC_ALL=C
  [[ ${#1} -eq 32 || $1 =~ ^[0-9a-fA-F]{64}$ || $1 =~ ^[A-Za-z0-9+/]{43}={0,2}$ ]]
}
