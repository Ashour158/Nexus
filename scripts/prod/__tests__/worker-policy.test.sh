#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
source scripts/prod/sweeper-lines.sh
POSTURE=policies
ok(){ :; }
fail(){ echo "$*" >&2; }
sweeper_provider_flag(){ printf '%s' "$flag"; }
sweeper_logs(){
  if [ "$1" = comm-service ]; then printf '%s\n' "$state"
  else awk -F'|' -v svc="$1" '$1 == svc {print $2}' scripts/prod/sweeper-lines.sh; fi
}
on='comm-service sequence poller running'
off='comm-service sequence poller disabled by provider policy'
for flag in true false; do
  state="$off"
  if [ "$flag" = true ]; then state="$on"; fi
  check_sweeps
  for invalid in "" "Sequence poller start failed; continuing" "$on $off" "$state Sequence poller start failed; continuing"; do
    state="$invalid"
    if check_sweeps 2>/dev/null; then echo 'Accepted invalid startup evidence' >&2; exit 1; fi
  done
  if [ "$flag" = true ]; then state="$off"; else state="$on"; fi
  if check_sweeps 2>/dev/null; then exit 1; fi
done
flag=invalid
if check_sweeps 2>/dev/null; then exit 1; fi
echo 'Provider policy gate scenarios passed'
