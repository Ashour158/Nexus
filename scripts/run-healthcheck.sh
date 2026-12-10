#!/usr/bin/env bash
# Wrapper the systemd timer runs: deep service health check, fail loud.
#
# Kept separate from scripts/healthcheck.sh so the webhook URL never has to be
# written into a unit file or the repository. Put the URL in
# /etc/nexus/healthcheck-webhook (mode 0600) or in ALERT_WEBHOOK_URL in the
# runtime dotenv.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/prod/lib.sh"

ENVFILE="${ENV_FILE:-$NEXUS_ENV_FILE}"
if [ -f "$ENVFILE" ]; then
  # shellcheck disable=SC1090
  set -a; . "$ENVFILE"; set +a
fi
if [ -z "${HEALTHCHECK_WEBHOOK:-}" ] && [ -f "${HEALTHCHECK_WEBHOOK_FILE:-/etc/nexus/healthcheck-webhook}" ]; then
  HEALTHCHECK_WEBHOOK="$(head -n1 "${HEALTHCHECK_WEBHOOK_FILE:-/etc/nexus/healthcheck-webhook}" | tr -d '\n')"
fi
export HEALTHCHECK_WEBHOOK="${HEALTHCHECK_WEBHOOK:-${ALERT_WEBHOOK_URL:-}}"

nexus_cd_repo
if bash "$HERE/healthcheck.sh"; then
  exit 0
fi

fail "one or more services are unhealthy (see the DOWN list above)"
if [ -z "$HEALTHCHECK_WEBHOOK" ]; then
  fail "no alert webhook configured, so nobody was notified:"
  fail "  set ALERT_WEBHOOK_URL in $ENVFILE, or write the URL to /etc/nexus/healthcheck-webhook (chmod 600)"
fi
exit 1
