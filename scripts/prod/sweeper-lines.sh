#!/usr/bin/env bash
# ============================================================================
# What each cross-tenant sweep must say, in one place
# ============================================================================
#
# Five services start a cross-tenant sweep: billing's renewal/dunning poller,
# blueprint's SLA poller, comm's sequence poller, approval's escalation worker
# and cadence's step runner. Each prints exactly one of two lines at startup: a
# positive line after it has connected as nexus_sweeper and asserted the
# privileges it declares, or a named not-started line when it cannot.
#
# WHICH of the two is correct depends on the posture that was installed:
#
#   role-only, off    the per-table sweeper grants live in INSTALL_COMMON, which
#                     these postures do not install, so the correct line is the
#                     not-started one, and it has to name the sweep.
#   policies          the grants exist, so the correct line is the positive one.
#   enforced          as policies.
#
# A service that printed NEITHER is the failure this exists for: a sweep that
# failed without saying so, which is how five workers stayed dead through nine
# green gates.
#
# This lives here rather than in the cold start gate because the staging deploy
# runs the same check after it starts the stack, at policies, where the positive
# five are the ones that must appear. One implementation, so the positive and
# negative verdicts cannot drift apart.
#
# The caller supplies two things and nothing else:
#   sweeper_logs <service>   prints that service's log
#   POSTURE                  the posture the caller installed
# and ok()/fail() from scripts/prod/lib.sh.
# ============================================================================

sweeper_expectation() {  # <posture> -> positive | not-started
  case "$1" in
    policies|enforced) printf 'positive' ;;
    *) printf 'not-started' ;;
  esac
}

check_sweeps() {
  local mode svc positive notstarted want got wrong rc=0
  mode="$(sweeper_expectation "$POSTURE")"
  printf '  posture %s: each sweep must print its %s line\n' "$POSTURE" "$mode" >&2
  while IFS='|' read -r svc positive notstarted; do
    [ -n "$svc" ] || continue
    if [ "$mode" = "positive" ]; then want="$positive"; wrong="$notstarted"
    else want="$notstarted"; wrong="$positive"; fi
    got="$(sweeper_logs "$svc" | grep -F -m1 -- "$want" || true)"
    if [ -n "$got" ]; then
      ok "$svc: $(printf '%s' "$got" | awk -v m="$want" 'i = index($0, m) { print substr($0, i) }' | sed -e 's/["}]*$//' | cut -c1-200)"
      continue
    fi
    got="$(sweeper_logs "$svc" | grep -F -m1 -- "$wrong" || true)"
    if [ -n "$got" ]; then
      fail "$svc printed its $mode-wrong line under posture $POSTURE: $(printf '%s' "$got" | awk -v m="$wrong" 'i = index($0, m) { print substr($0, i) }' | sed -e 's/["}]*$//' | cut -c1-200)"
    else
      fail "$svc printed neither its positive nor its not-started line, so its sweep failed without saying so"
    fi
    rc=1
  done <<'SWEEPS'
billing-service|Subscription renewal/dunning poller started (sweeper role verified)|Subscription poller failed to start; continuing without renewals/dunning
blueprint-service|Blueprint SLA poller started (sweeper role verified)|Blueprint SLA poller NOT started: no cross-tenant access
comm-service|comm-service sequence poller running|Sequence poller start failed; continuing
approval-service|approval escalation worker started (sweeper role verified)|Escalation worker NOT started: no cross-tenant access
cadence-service|cadence step runner started (sweeper role verified)|cadence step runner NOT started: no cross-tenant access
SWEEPS
  return "$rc"
}
