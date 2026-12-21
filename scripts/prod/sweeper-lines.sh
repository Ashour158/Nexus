#!/usr/bin/env bash
# ============================================================================
# What each cross-tenant sweep must say, in one place
# ============================================================================
#
# Six services start a sweep that no request triggers: billing's renewal/dunning
# poller, blueprint's SLA poller, comm's sequence poller, approval's escalation
# worker, cadence's step runner and ticket's SLA breach poller. Each prints
# exactly one of two lines at startup: a positive line after it has established
# that it can reach the rows it sweeps, or a named not-started line when it
# cannot.
#
# All six are the same shape now, and none of them connects as nexus_sweeper: each
# enumerates tenant ids through nexus_active_tenants() and does every read, claim and
# write per tenant as the application role inside a binding. That is narrower than a
# sweeper holding UPDATE on the table, so it is what main does, and it means
# ticket's positive line is correct in EVERY posture rather than only where the
# sweeper grants exist. Its row says `any` for that reason, and it still fails the
# check if the service prints neither line.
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
# The caller supplies these helpers and settings:
#   sweeper_provider_flag     prints the live comm-service provider flag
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
  while IFS='|' read -r svc positive notstarted applies; do
    [ -n "$svc" ] || continue
    rowmode="$mode"
    if [ "$svc" = comm-service ]; then
      # Check the effective policy in the running container. Never infer
      # "disabled" from silence, nor accept a failed startup as disabled.
      local provider_mode output expected opposite
      provider_mode="$(sweeper_provider_flag)" || { fail 'Cannot verify comm-service provider policy'; return 1; }
      case "$provider_mode" in
        true) expected="$positive"; opposite='comm-service sequence poller disabled by provider policy' ;;
        false) expected='comm-service sequence poller disabled by provider policy'; opposite="$positive" ;;
        *) fail 'Invalid comm-service provider policy'; return 1 ;;
      esac
      output="$(sweeper_logs "$svc")" || { fail 'Cannot read comm-service logs'; return 1; }
      if ! grep -Fq -- "$expected" <<< "$output" ||
         grep -Fq -- "$opposite" <<< "$output" ||
         grep -Fq -- "$notstarted" <<< "$output"; then
        fail "$svc did not uniquely report expected state: $expected"
        rc=1
      else
        ok "$svc: $expected"
      fi
      continue
    fi
    # `any` is for a sweep whose positive line is correct in every posture: it does
    # not depend on the sweeper grants, so asserting the not-started line under
    # role-only would be asserting something that is not true.
    [ "${applies:-}" = "any" ] && rowmode="positive"
    if [ "$rowmode" = "positive" ]; then want="$positive"; wrong="$notstarted"
    else want="$notstarted"; wrong="$positive"; fi
    got="$(sweeper_logs "$svc" | grep -F -m1 -- "$want" || true)"
    if [ -n "$got" ]; then
      ok "$svc: $(printf '%s' "$got" | awk -v m="$want" 'i = index($0, m) { print substr($0, i) }' | sed -e 's/["}]*$//' | cut -c1-200)"
      continue
    fi
    got="$(sweeper_logs "$svc" | grep -F -m1 -- "$wrong" || true)"
    if [ -n "$got" ]; then
      fail "$svc printed its $rowmode-wrong line under posture $POSTURE: $(printf '%s' "$got" | awk -v m="$wrong" 'i = index($0, m) { print substr($0, i) }' | sed -e 's/["}]*$//' | cut -c1-200)"
    else
      fail "$svc printed neither its positive nor its not-started line, so its sweep failed without saying so"
    fi
    rc=1
  done <<'SWEEPS'
billing-service|Subscription renewal/dunning poller started (tenant walk via nexus_active_tenants)|Subscription poller failed to start; continuing without renewals/dunning|any
blueprint-service|Blueprint SLA poller started (tenant walk via nexus_active_tenants)|Blueprint SLA poller NOT started: the tenant enumeration failed|any
comm-service|comm-service sequence poller running|Sequence poller start failed; continuing|any
approval-service|approval escalation worker started (tenant walk)|Escalation worker NOT started: no cross-tenant access|any
cadence-service|cadence step runner started (tenant walk via nexus_active_tenants)|cadence step runner NOT started: no cross-tenant access|any
ticket-service|SLA breach poller started (tenant enumeration verified)|SLA breach poller NOT started: nexus_active_tenants('Ticket') is not callable|any
SWEEPS
  return "$rc"
}
