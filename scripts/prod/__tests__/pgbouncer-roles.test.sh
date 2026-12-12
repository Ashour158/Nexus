#!/usr/bin/env bash
# Every role that connects through pgbouncer must exist in pgbouncer's auth file.
#
# pgbouncer's auth file is generated at container start by
# infrastructure/postgres/pgbouncer/docker-entrypoint.sh, and the entrypoint only
# writes a role when the matching PGBOUNCER_<ROLE>_USER/PASSWORD pair is set. A
# role that connects but is not written cannot authenticate, and the failure is
# quiet: a relay or a sweep that cannot log in retries instead of crashing, so no
# healthcheck fails and nothing looks wrong until an event does not arrive.
#
# That is not hypothetical. #137 replaced the relay's two variables with the SLA
# sweep's, so outbox-relay lost its credential while the sweep gained a variable
# pair that the entrypoint never read. Both are asserted here.
#
#   bash scripts/prod/__tests__/pgbouncer-roles.test.sh
#
# Exit codes: 0 every role is wired, 1 at least one is not.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
COMPOSE="$REPO/docker-compose.yml"
ENTRY="$REPO/infrastructure/postgres/pgbouncer/docker-entrypoint.sh"

for f in "$COMPOSE" "$ENTRY"; do
  [ -f "$f" ] || { echo "FAIL: missing $f" >&2; exit 1; }
done

fails=0

# Every user that reaches pgbouncer, from the connection strings in compose.
# A URL looks like postgresql://${POSTGRES_RELAY_USER:-nexus_relay}:${...}@pgbouncer:6432/db
roles="$(
  python3 - "$COMPOSE" <<'PYEXTRACT'
import re, sys
text = open(sys.argv[1]).read()
# postgresql://<user>:<password>@pgbouncer:6432/<db>, where user may be a
# ${VAR:-default} reference. The password can contain ':' inside its own
# reference, so the user is matched explicitly rather than by splitting on ':'.
pattern = re.compile(
    r"postgresql://(?:\$\{[A-Z_]+:-([^}]*)\}|([A-Za-z0-9_]+)):[^@\s]*@pgbouncer:6432"
)
print("\n".join(sorted({m.group(1) or m.group(2) for m in pattern.finditer(text)})))
PYEXTRACT
)"
[ -n "$roles" ] || { echo "FAIL: no pgbouncer connection strings found in docker-compose.yml" >&2; exit 1; }

for role in $roles; do
  # The compose variable whose default is this role, if any.
  var="$(
    sed -n "s/^ *\(PGBOUNCER_[A-Z_]*_USER\): *\${[A-Z_]*:-$role}.*/\1/p" "$COMPOSE" | head -1
  )"
  if [ -z "$var" ]; then
    echo "FAIL: role '$role' connects through pgbouncer but no PGBOUNCER_*_USER in docker-compose.yml defaults to it"
    fails=$((fails + 1))
    continue
  fi
  if ! grep -q "$var" "$ENTRY"; then
    echo "FAIL: $var is set in compose for role '$role' but docker-entrypoint.sh never reads it, so no auth entry is written"
    fails=$((fails + 1))
    continue
  fi
  echo "ok   role '$role' is wired through $var and written by the entrypoint"
done

# The entrypoint's relay and sweep branches are what the two quiet failures
# looked like; assert the messages that say a role is missing still exist, so a
# future edit cannot silently drop the branch and leave a cheerful log.
for v in PGBOUNCER_RELAY_USER PGBOUNCER_SLA_SWEEP_USER; do
  if grep -q "cannot authenticate through pgbouncer" "$ENTRY" && grep -q "$v" "$ENTRY"; then
    echo "ok   $v is handled by the entrypoint"
  else
    echo "FAIL: $v is not handled by docker-entrypoint.sh"
    fails=$((fails + 1))
  fi
done

echo
if [ "$fails" -eq 0 ]; then
  echo "every pgbouncer role is wired end to end"
  exit 0
fi
echo "$fails pgbouncer role check(s) failed"
exit 1
