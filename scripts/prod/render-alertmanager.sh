#!/usr/bin/env bash
# Render the Alertmanager config with real credentials, outside the repository.
#
# The committed infrastructure/prometheus/alertmanager.tmpl.yml is a template: it
# cannot contain a webhook URL or a PagerDuty key. Alertmanager does not expand
# ${VARS} itself, so if nobody renders it, the container loads a literal
# '${ALERT_WEBHOOK_URL}' and either refuses to start or drops every alert while
# looking configured. This produces the resolved file (default
# /etc/nexus/alertmanager.yml, mode 0600) and deploy.sh mounts it through
# NEXUS_ALERTMANAGER_CONFIG.
#
#   sudo scripts/prod/render-alertmanager.sh
#   sudo scripts/prod/render-alertmanager.sh --out /etc/nexus/alertmanager.yml
#
# ALERT_WEBHOOK_URL is required. SLACK_WEBHOOK_URL and PAGERDUTY_SERVICE_KEY are
# optional; the receivers that would use them are removed when they are empty.
#
# Exit codes: 0 rendered and validated, 1 refused or failed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

OUT="${NEXUS_ALERTMANAGER_CONFIG:-/etc/nexus/alertmanager.yml}"
TEMPLATE="infrastructure/prometheus/alertmanager.tmpl.yml"

usage() { sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo
REPO_ROOT="$(pwd)"

case "$OUT" in
  /*) ;;
  *) die "--out must be an absolute path" ;;
esac
case "$OUT" in
  "$REPO_ROOT"/*) die "refusing to write the resolved config inside the repository ($OUT)" ;;
esac

[ -f "$NEXUS_ENV_FILE" ] || die "runtime dotenv not found: $NEXUS_ENV_FILE (run scripts/prod/secrets-init.sh first)"
[ -f "$TEMPLATE" ] || die "template missing: $TEMPLATE"
command -v envsubst >/dev/null 2>&1 || die "envsubst is required (package: gettext-base)"

ALERT_WEBHOOK_URL="$(dotenv_value ALERT_WEBHOOK_URL "$NEXUS_ENV_FILE")"
SLACK_WEBHOOK_URL="$(dotenv_value SLACK_WEBHOOK_URL "$NEXUS_ENV_FILE")"
PAGERDUTY_SERVICE_KEY="$(dotenv_value PAGERDUTY_SERVICE_KEY "$NEXUS_ENV_FILE")"
DOMAIN_VALUE="$(dotenv_value DOMAIN "$NEXUS_ENV_FILE")"
[ -n "$DOMAIN_VALUE" ] || DOMAIN_VALUE="nexus"

if [ -z "$ALERT_WEBHOOK_URL" ]; then
  die "ALERT_WEBHOOK_URL is not set in $NEXUS_ENV_FILE.
       Without a webhook destination Alertmanager starts with an unrouted config
       and every alert is lost. Set it to a JSON webhook (Slack relay, Discord,
       or any endpoint that accepts Alertmanager's payload)."
fi
case "$ALERT_WEBHOOK_URL" in
  http://*|https://*) ;;
  *) die "ALERT_WEBHOOK_URL must start with http:// or https://" ;;
esac

export ALERT_WEBHOOK_URL SLACK_WEBHOOK_URL PAGERDUTY_SERVICE_KEY DOMAIN_VALUE
mkdir -p "$(dirname "$OUT")"
umask 077
tmp="${OUT}.tmp.$$"
trap 'rm -f "$tmp"' EXIT HUP INT TERM

envsubst '${ALERT_WEBHOOK_URL} ${SLACK_WEBHOOK_URL} ${PAGERDUTY_SERVICE_KEY} ${DOMAIN_VALUE}' \
  < "$TEMPLATE" > "$tmp.rendered"

# Drop optional receiver blocks that ended up empty: 'url: ""' is rejected by
# Alertmanager at startup, which would take the whole alerting path down.
awk '
  /^    (slack_configs|pagerduty_configs):$/ { inblk = 1; buf = $0 "\n"; next }
  inblk && /^      / { buf = buf $0 "\n"; next }
  inblk {
    if (buf ~ /: ""$/) { inblk = 0; next }   # empty credential → drop the block
    printf "%s", buf; inblk = 0
  }
  { print }
  END { if (inblk && buf !~ /: ""$/) printf "%s", buf }
' "$tmp.rendered" > "$tmp"
rm -f "$tmp.rendered"

if grep -qE '\$\{[A-Z_]+\}' "$tmp"; then
  die "rendered config still contains unexpanded placeholders:
$(grep -nE '\$\{[A-Z_]+\}' "$tmp" | head -5)"
fi
if grep -qE ':\s*""\s*$' "$tmp"; then
  die "rendered config has an empty value that Alertmanager rejects:
$(grep -nE ':\s*""\s*$' "$tmp" | head -5)"
fi

# Structural validation. PyYAML is present on the deploy host only if it was
# installed; when it is missing we still refuse obviously broken output.
if python3 -c 'import yaml' 2>/dev/null; then
  python3 - "$tmp" <<'PY'
import sys, yaml
path = sys.argv[1]
d = yaml.safe_load(open(path))
assert isinstance(d, dict), "top level must be a mapping"
route = d.get("route") or {}
assert route.get("receiver"), "route.receiver is required"
names = {r.get("name") for r in (d.get("receivers") or [])}
assert route["receiver"] in names, f"route receiver {route['receiver']!r} is not defined"
for r in route.get("routes") or []:
    assert r.get("receiver") in names, f"child route receiver {r.get('receiver')!r} is not defined"
for rec in d.get("receivers") or []:
    for key in ("webhook_configs", "slack_configs", "pagerduty_configs"):
        for cfg in rec.get(key) or []:
            for field in ("url", "api_url", "service_key"):
                if field in cfg:
                    assert cfg[field], f"receiver {rec['name']} has an empty {field}"
print("config structure ok")
PY
else
  warn "python3/PyYAML not available; skipping structural validation of the rendered config"
fi

chmod 600 "$tmp"
mv "$tmp" "$OUT"
trap - EXIT HUP INT TERM

ok "resolved Alertmanager config: $OUT"
printf '  receivers kept: %s\n' "$(grep -cE '^  - name: ' "$OUT" || echo '?')" >&2
printf '  deploy.sh mounts this automatically when the file exists.\n' >&2
