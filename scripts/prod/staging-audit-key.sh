#!/usr/bin/env bash
# Upgrade an existing staging environment before the first disk spool.
set +x
set -euo pipefail
umask 077
file=/etc/nexus/staging.env
[[ -f "$file" && ! -L "$file" && "$(stat -c %a "$file")" == 600 ]] || { echo 'Expected a private staging environment file.' >&2; exit 1; }
exec 9<"$file"
flock -x 9
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?AUDIT_RECOVERY_KEY[[:space:]]*=' "$file"; then
  awk '/^AUDIT_RECOVERY_KEY=/{n++; sub(/^AUDIT_RECOVERY_KEY=/,""); valid=length($0)>=32} END{exit !(n==1 && valid)}' "$file" ||
    { echo 'Check the existing staging recovery key. It was not changed.' >&2; exit 1; }
  exit 0
fi
volumes="$(docker volume ls --format '{{.Name}}')"
if grep -q 'audit_spool_' <<<"$volumes"; then
  echo 'Existing spool detected. Recover its original key before deployment.' >&2
  exit 1
fi
key="$(openssl rand -hex 32)"
[[ "$key" =~ ^[a-f0-9]{64}$ ]]
printf '\nAUDIT_RECOVERY_KEY=%s\n' "$key" >> "$file"
echo 'Initialized the first staging audit recovery key. Include it in the separate key backup.'
