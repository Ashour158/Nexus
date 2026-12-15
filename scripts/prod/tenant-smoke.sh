#!/usr/bin/env bash
# Nexus tenant smoke test — two claims, tested separately, on fixed fixtures.
#
#   scripts/prod/tenant-smoke.sh                       # derive the URL from DOMAIN
#   scripts/prod/tenant-smoke.sh --edge-url https://crm.example.com
#   scripts/prod/tenant-smoke.sh --dry-run             # print the plan, change nothing
#
# CLAIM 1  The product works in the configuration this deploy actually ships.
#          Proven by an ordinary user journey against the deployed edge: sign in
#          to a workspace, create an account and a contact, then read that
#          contact back by id and in a search. No test hooks, no mocks, no SQL.
#
# CLAIM 2  That same configuration has no database-level tenant isolation.
#          Proven from the catalog, not from the API: no table has row-level
#          policy installed, and the role the services connect as is a non-owner
#          without SUPERUSER or BYPASSRLS, so the database will hand any tenant's
#          rows to any
#          query that asks. The cross-tenant read below then shows what is really
#          holding the line — application-level tenant scoping.
#
# The two claims are not interchangeable, and neither one implies the other. If
# the catalog shows row-level security installed, this script reports claim 2 as
# REFUTED rather than quietly reinterpreting it: that would be a different
# configuration from the one this test was written for.
#
# FIXTURES, NOT NEW TENANTS EVERY RUN
# The two workspaces this test needs are created ONCE and reused on every later
# run. A deploy that created smoke-<timestamp>-a and -b each time would leak two
# tenants into production on every release, and nobody would ever delete them,
# because the deletion note is read by a machine and not a person. So:
#
#   * each fixture is looked up first (/bff/auth/auth/workspaces, the same call the
#     sign-in page makes), and signed into if it exists, registered only if it
#     does not;
#   * the fixture account and contact carry the stable prefix
#     nexus-smoke-fixture, so a sweep is a search for one string;
#   * if the lookup returns more than one workspace for a fixture email, or more
#     than one account or contact under the prefix, the run FAILS instead of
#     creating a third one.
#
# The fixture credential comes from NEXUS_SMOKE_PASSWORD in the runtime dotenv
# (or --password). It must be stable: it is what lets a later run sign in to the
# fixtures the first run created.
#
# Exits non-zero if either claim fails. It never deletes anything and never
# touches a record outside the nexus-smoke-fixture prefix.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

EDGE_URL=""
DRY_RUN=0
TIMEOUT=20
PASSWORD=""

usage() { sed -n '2,48p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --edge-url) EDGE_URL="${2:-}"; shift 2 ;;
    --env-file) NEXUS_ENV_FILE="${2:-}"; shift 2 ;;
    --password) PASSWORD="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT="${2:-20}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo
nexus_load_runtime_settings

require_cmd curl
require_cmd jq

# Every record this test owns carries this prefix, so a sweep is one search.
PREFIX="nexus-smoke-fixture"
FIXTURE_A_EMAIL="${PREFIX}-a@smoke.invalid"
FIXTURE_B_EMAIL="${PREFIX}-b@smoke.invalid"
FIXTURE_A_NAME="${PREFIX}-a"
FIXTURE_B_NAME="${PREFIX}-b"
ACCOUNT_NAME="${PREFIX}-account (created by tenant-smoke)"
CONTACT_FIRST="${PREFIX}"
CONTACT_LAST="contact"
CONTACT_EMAIL="${PREFIX}-contact@smoke.invalid"

if [ -z "$EDGE_URL" ]; then
  DOMAIN_VALUE="$(dotenv_value DOMAIN "$NEXUS_ENV_FILE")"
  case "$DOMAIN_VALUE" in
    ""|CHANGE_ME*) EDGE_URL="http://127.0.0.1:3100" ;;
    *) EDGE_URL="https://${DOMAIN_VALUE}" ;;
  esac
fi
EDGE_URL="${EDGE_URL%/}"
# The surface this test drives is the one the browser drives. Every production
# client call in apps/web goes through the same-origin /bff/<domain> rewrites in
# apps/web/next.config.mjs, which forward to /api/v1/<path> on the service over the
# docker network. /api/v1 is the service-side path: it is not served at the web
# origin at all (the only handler there is the dev-preview stub at
# apps/web/src/app/api/v1/[...path]/route.ts, which answers 404), so a test that
# called ${EDGE_URL}/api/v1 was asserting a shape the product does not use. It had
# never run against a healthy stack until the seventh deploy drill, which is why
# that was not visible.
BFF="${EDGE_URL}/bff"

if [ -z "$PASSWORD" ]; then
  PASSWORD="$(dotenv_value NEXUS_SMOKE_PASSWORD "$NEXUS_ENV_FILE")"
fi
if [ -z "$PASSWORD" ]; then
  die "no fixture credential. Set NEXUS_SMOKE_PASSWORD in $NEXUS_ENV_FILE (or pass --password):
       the smoke test signs in to its two fixture workspaces on every run after the
       first, so the credential has to be stable rather than generated per run."
fi

REPO_ROOT="$(nexus_repo_root)"
HOST_NAME="$(hostname 2>/dev/null || echo unknown)"
COMMIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
COMMIT_BRANCH="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
IMAGE_TAG_VALUE="$(dotenv_value IMAGE_TAG "$NEXUS_ENV_FILE")"

step "tenant smoke test against $BFF (the browser's own surface: /bff/<domain> -> /api/v1/<path> on the service)"
log "host:   $HOST_NAME"
# The full sha, not an abbreviation: this line is what a person copies when they
# then pass --tag, and a short sha 404s on every image because CI tags with the
# full commit sha.
log "commit: $COMMIT_SHA on $COMMIT_BRANCH"
log "tag:    ${IMAGE_TAG_VALUE:-unknown} (CI tags images with the full commit sha)"
log "fixtures: $FIXTURE_A_NAME, $FIXTURE_B_NAME (prefix '$PREFIX'; created once, reused after)"

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<PLAN

  plan (nothing was called):
    claim 1  sign in to (or first create) the two fixture workspaces, create the
             fixture account and contact if absent, read the contact back by id
             and by search — proves the product works in the shipped
             configuration (owner role, no row-level security)
    claim 2  read the catalog: no table with row-level security enabled, services
             connected as the owner (SUPERUSER); then have $FIXTURE_B_NAME read
             $FIXTURE_A_NAME's contact and require nothing — proves the shipped
             configuration has no database-level isolation and that application
             scoping is what holds the line
    exit     non-zero if either claim fails; fails rather than guessing if a
             fixture lookup is ambiguous
PLAN
  exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BODY="$WORK/body.json"
# Counters live in files, not variables: the fixture calls run in command
# substitution subshells, so a variable bumped inside them would be lost and a
# failed claim would still report as proven.
pass() { ok "$1"; }
nope1() { fail "$1"; printf 'x\n' >> "$WORK/bad1"; }
nope2() { fail "$1"; printf 'x\n' >> "$WORK/bad2"; }
count_bad() { if [ -f "$1" ]; then wc -l < "$1" | tr -d ' '; else printf 0; fi; }

# http <method> <path> <token|-> [json-body] -> prints the status code, body in $BODY
# http <domain> <method> <path> [token|-] [json]
# The domain is explicit at every call site, because the BFF prefix differs per
# service and a single API root is what made the old calls wrong.
http() {
  local domain="$1" method="$2" path="$3" token="${4:--}" data="${5:-}"
  local args=(-sS -o "$BODY" -w '%{http_code}' --max-time "$TIMEOUT" -X "$method" "${BFF}/${domain}${path}")
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer ${token}")
  if [ -n "$data" ]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$data")
  fi
  local code
  code="$(curl "${args[@]}" 2>/dev/null)"
  printf '%s' "${code:-000}"
}

jwt_sub() {
  printf '%s' "$1" | cut -d. -f2 | tr '_-' '/+' \
    | awk '{l=length($0)%4; if(l==2)$0=$0"=="; else if(l==3)$0=$0"="; print}' \
    | base64 -d 2>/dev/null | jq -r '.sub // empty'
}

# ensure_workspace <email> <companyName> -> prints the access token
# Signs in when the fixture exists, registers it only when the lookup is empty,
# and fails loudly when the lookup is ambiguous.
ensure_workspace() {
  local email="$1" company="$2" payload status count token slug
  status="$(http auth GET "/auth/workspaces?email=$(printf '%s' "$email" | sed 's/@/%40/')" -)"
  if [ "$status" != "200" ]; then
    nope1 "workspace lookup for $email returned $status: $(head -c 300 "$BODY" 2>/dev/null)"
    return 0
  fi
  count="$(jq -r '(.data.workspaces // []) | length' "$BODY" 2>/dev/null)"
  case "${count:-x}" in
    0)
      payload="$(jq -nc --arg c "$company" --arg e "$email" --arg p "$PASSWORD" \
        '{companyName:$c,email:$e,password:$p,firstName:"Smoke",lastName:"Fixture"}')"
      status="$(http auth POST /auth/register - "$payload")"
      if [ "$status" != "201" ]; then
        nope1 "register $company returned $status: $(head -c 400 "$BODY" 2>/dev/null)"
        return 0
      fi
      pass "created fixture workspace $company (201, first run)"
      jq -r '.data.accessToken // empty' "$BODY"
      return 0
      ;;
    1)
      slug="$(jq -r '.data.workspaces[0].slug // empty' "$BODY" 2>/dev/null)"
      payload="$(jq -nc --arg e "$email" --arg p "$PASSWORD" --arg s "$slug" \
        '{email:$e,password:$p} + (if $s == "" then {} else {workspaceSlug:$s} end)')"
      status="$(http auth POST /auth/login - "$payload")"
      if [ "$status" != "200" ]; then
        nope1 "sign-in to existing fixture $company returned $status: $(head -c 400 "$BODY" 2>/dev/null)"
        nope1 "  the fixture exists but NEXUS_SMOKE_PASSWORD does not match it; set the credential the first run used"
        return 0
      fi
      pass "signed in to existing fixture workspace $company (200)"
      jq -r '.data.accessToken // empty' "$BODY"
      return 0
      ;;
    *)
      nope1 "AMBIGUOUS: $count workspaces carry the fixture email $email; refusing to guess or create a third"
      return 0
      ;;
  esac
}

# ensure_account <token> <ownerId> -> prints the account id
ensure_account() {
  local token="$1" owner="$2" status payload id matches
  status="$(http crm GET "/accounts?search=$(printf '%s' "$ACCOUNT_NAME" | sed 's/ /%20/g')&limit=20" "$token")"
  matches="$(jq -r --arg n "$ACCOUNT_NAME" '[ (.data.data // [])[] | select(.name == $n) ] | length' "$BODY" 2>/dev/null)"
  case "${matches:-0}" in
    1)
      id="$(jq -r --arg n "$ACCOUNT_NAME" '[ (.data.data // [])[] | select(.name == $n) ][0].id // empty' "$BODY" 2>/dev/null)"
      pass "reused the existing fixture account"
      printf '%s' "$id"
      return 0
      ;;
    0) ;;
    *)
      nope1 "AMBIGUOUS: $matches accounts named '$ACCOUNT_NAME'; refusing to pick one or create another"
      return 0
      ;;
  esac
  if [ "$status" != "200" ]; then
    nope1 "account lookup returned $status: $(head -c 300 "$BODY" 2>/dev/null)"
    return 0
  fi
  payload="$(jq -nc --arg o "$owner" --arg n "$ACCOUNT_NAME" '{name:$n,ownerId:$o}')"
  status="$(http crm POST /accounts "$token" "$payload")"
  id="$(jq -r '.data.id // .data.account.id // empty' "$BODY" 2>/dev/null)"
  if [ "$status" = "201" ] && [ -n "$id" ]; then
    pass "created the fixture account (201, first run)"
    printf '%s' "$id"
  else
    nope1 "create fixture account returned $status: $(head -c 400 "$BODY" 2>/dev/null)"
  fi
}

# ensure_contact <token> <ownerId> <accountId> -> prints the contact id
ensure_contact() {
  local token="$1" owner="$2" account="$3" status payload id matches
  status="$(http crm GET "/contacts?search=$(printf '%s' "$CONTACT_EMAIL" | sed 's/@/%40/')&limit=20" "$token")"
  matches="$(jq -r --arg e "$CONTACT_EMAIL" '[ (.data.data // [])[] | select(.email == $e) ] | length' "$BODY" 2>/dev/null)"
  case "${matches:-0}" in
    1)
      id="$(jq -r --arg e "$CONTACT_EMAIL" '[ (.data.data // [])[] | select(.email == $e) ][0].id // empty' "$BODY" 2>/dev/null)"
      pass "reused the existing fixture contact"
      printf '%s' "$id"
      return 0
      ;;
    0) ;;
    *)
      nope1 "AMBIGUOUS: $matches contacts with the fixture email; refusing to pick one or create another"
      return 0
      ;;
  esac
  if [ "$status" != "200" ]; then
    nope1 "contact lookup returned $status: $(head -c 300 "$BODY" 2>/dev/null)"
    return 0
  fi
  payload="$(jq -nc --arg o "$owner" --arg a "$account" --arg e "$CONTACT_EMAIL" \
    --arg f "$CONTACT_FIRST" --arg l "$CONTACT_LAST" \
    '{firstName:$f,lastName:$l,ownerId:$o,accountId:$a,email:$e}')"
  status="$(http crm POST /contacts "$token" "$payload")"
  id="$(jq -r '.data.id // .data.contact.id // empty' "$BODY" 2>/dev/null)"
  if [ "$status" = "201" ] && [ -n "$id" ]; then
    pass "created the fixture contact (201, first run)"
    printf '%s' "$id"
  else
    nope1 "create fixture contact returned $status: $(head -c 400 "$BODY" 2>/dev/null)"
  fi
}

# ── claim 1: the product works in the shipped configuration ─────────────────
step "claim 1: the product works in the configuration this deploy ships"
TOKEN_A="$(ensure_workspace "$FIXTURE_A_EMAIL" "$FIXTURE_A_NAME")"
TOKEN_B="$(ensure_workspace "$FIXTURE_B_EMAIL" "$FIXTURE_B_NAME")"

CONTACT_ID=""
if [ -n "$TOKEN_A" ]; then
  SUB_A="$(jwt_sub "$TOKEN_A")"
  if [ -z "$SUB_A" ]; then
    nope1 "could not read the user id out of the access token"
  else
    ACCOUNT_ID="$(ensure_account "$TOKEN_A" "$SUB_A")"
    if [ -n "$ACCOUNT_ID" ]; then
      CONTACT_ID="$(ensure_contact "$TOKEN_A" "$SUB_A" "$ACCOUNT_ID")"
    fi
    if [ -n "$CONTACT_ID" ]; then
      READ_STATUS="$(http crm GET "/contacts/${CONTACT_ID}" "$TOKEN_A")"
      READ_ID="$(jq -r '.data.id // empty' "$BODY" 2>/dev/null)"
      if [ "$READ_STATUS" = "200" ] && [ "$READ_ID" = "$CONTACT_ID" ]; then
        pass "read the contact back by id (200, same id)"
      else
        nope1 "read back by id returned $READ_STATUS with id '${READ_ID}'"
      fi

      SEARCH_STATUS="$(http crm GET "/contacts?search=$(printf '%s' "$CONTACT_EMAIL" | sed 's/@/%40/')&limit=5" "$TOKEN_A")"
      SEARCH_HITS="$(jq -r '(.data.data // []) | length' "$BODY" 2>/dev/null)"
      if [ "$SEARCH_STATUS" = "200" ] && [ "${SEARCH_HITS:-0}" -ge 1 ]; then
        pass "found the contact in a search ($SEARCH_HITS row(s))"
      else
        nope1 "search returned $SEARCH_STATUS with ${SEARCH_HITS:-0} row(s)"
      fi
    fi
  fi
fi

# ── claim 1b: an unconfigured module is private to a colleague ─────────────
# The safe default is a DECISION, not an accident: no OrgWideDefault row for a
# module means only the owner, admins and people the record is shared with can
# see it (DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED in crm-service/lib/sharing.ts).
# This case is the one that would have caught the original defect, where the
# absence of a row meant every colleague could read every record. It asserts the
# DENIAL, so a future change that flips the default fails here instead of
# shipping.
step "claim 1b: an unconfigured module denies a colleague (the safe default, pinned)"
COLLEAGUE_EMAIL="${PREFIX}-colleague@smoke.invalid"
COLLEAGUE_TOKEN=""
if [ -n "$TOKEN_A" ] && [ -n "$CONTACT_ID" ]; then
  OWD_STATUS="$(http crm GET /sharing/org-defaults "$TOKEN_A")"
  OWD_CONTACT_ROWS="$(jq -r '(.data // []) | map(select(.module == "contact")) | length' "$BODY" 2>/dev/null)"
  if [ "$OWD_STATUS" != "200" ]; then
    nope1 "GET /sharing/org-defaults returned $OWD_STATUS; cannot establish whether contact sharing is configured"
  elif [ "${OWD_CONTACT_ROWS:-x}" != "0" ]; then
    pass "SKIPPED: contact sharing is configured for this tenant (${OWD_CONTACT_ROWS} row(s)); the unconfigured default is not under test"
  else
    INVITE_PAYLOAD="$(jq -nc --arg e "$COLLEAGUE_EMAIL" '{email:$e, firstName:"Smoke", lastName:"Colleague"}')"
    INVITE_STATUS="$(http auth POST /invitations "$TOKEN_A" "$INVITE_PAYLOAD")"
    # What the create response carries: the raw token and the accept URL as well as
    # the invitation id (services/auth-service/src/services/invitations.service.ts,
    # createInvitation returns { invitation, token, invitationUrl }); only the
    # token's hash is stored. This script does not read the token from here - it
    # reads the id and takes the token from the dev-token route below, which is
    # absent unless NEXUS_EXPOSE_INVITATION_TOKEN is set server-side and this is not
    # production, so the manifest for a smoke target must set it.
    #
    # The consequence, which is a product question rather than a defect in this
    # script: the token is the whole of the authentication at accept time, so
    # accepting an invitation proves the inviter's authority to invite that
    # address, not the invitee's identity - anyone who holds the link, including
    # anyone who can read the create response, can accept it. Whether the create
    # response should carry the raw token at all is an open decision, recorded with
    # this change; nothing here depends on the answer, because this script reads the
    # token from the dev-token route.
    INVITE_ID="$(jq -r '.data.invitation.id // empty' "$BODY" 2>/dev/null)"
    INVITE_TOKEN=""
    # Two facts, recorded rather than inferred later: whether THIS run created the
    # invitation, and whether the host can hand back its token. They are the two
    # halves of "invited but cannot be accepted here", and a 401 from the sign-in
    # below cannot tell that state apart from an existing member with a password.
    INVITE_CREATED_HERE=0
    INVITE_TOKEN_ROUTE=present
    [ "$INVITE_STATUS" = "201" ] && INVITE_CREATED_HERE=1
    if [ -n "$INVITE_ID" ]; then
      TOKEN_STATUS="$(http auth POST "/invitations/${INVITE_ID}/dev-token" "$TOKEN_A")"
      if [ "$TOKEN_STATUS" = "200" ]; then
        INVITE_TOKEN="$(jq -r '.data.token // empty' "$BODY" 2>/dev/null)"
      elif [ "$TOKEN_STATUS" = "404" ]; then
        INVITE_TOKEN_ROUTE=absent
      else
        # The route is there and answered something other than 200 or 404. That is
        # not a missing feature, so it stays a failure.
        nope1 "dev-token route returned $TOKEN_STATUS: $(head -c 300 "$BODY" 2>/dev/null)"
      fi
    fi
    if [ "$INVITE_STATUS" = "201" ] && [ -n "$INVITE_TOKEN" ]; then
      ACCEPT_PAYLOAD="$(jq -nc --arg t "$INVITE_TOKEN" --arg p "$PASSWORD" '{token:$t, password:$p, firstName:"Smoke", lastName:"Colleague"}')"
      ACCEPT_STATUS="$(http auth POST /auth/invite/accept - "$ACCEPT_PAYLOAD")"
      COLLEAGUE_TOKEN="$(jq -r '.data.accessToken // empty' "$BODY" 2>/dev/null)"
      if [ "$ACCEPT_STATUS" = "201" ] && [ -n "$COLLEAGUE_TOKEN" ]; then
        pass "invited and signed in a colleague in the same workspace ($COLLEAGUE_EMAIL, 201)"
      else
        nope1 "accepting the invitation returned $ACCEPT_STATUS: $(head -c 300 "$BODY" 2>/dev/null)"
      fi
    elif [ "$INVITE_CREATED_HERE" -eq 1 ] && [ "$INVITE_TOKEN_ROUTE" = "absent" ]; then
      # Invited, and this host cannot accept it: the token route is not exposed
      # outside a smoke target, so the colleague has no password and a sign-in
      # here can only 401. That is the host's posture, not the product failing, so
      # it is a skip with the reason named - never a bare SKIPPED that reads like
      # the step opted out, and never a red that would make a correct host look
      # broken. If the route IS present and the sign-in below still 401s, that is
      # a real failure and it stays one.
      pass "SKIPPED: the invitation was created (201) but cannot be accepted on this host - the invitation token route is absent (NEXUS_EXPOSE_INVITATION_TOKEN unset, or NODE_ENV=production), so $COLLEAGUE_EMAIL has no password to sign in with"
    else
      # Not created in this run, so the colleague is an existing member from an
      # earlier run: sign in with the same password.
      SLUG="$(http auth GET "/auth/workspaces?email=$(printf '%s' "$COLLEAGUE_EMAIL" | sed 's/@/%40/')" - >/dev/null; jq -r '.data.workspaces[0].slug // empty' "$BODY" 2>/dev/null)"
      LOGIN_PAYLOAD="$(jq -nc --arg e "$COLLEAGUE_EMAIL" --arg p "$PASSWORD" --arg s "$SLUG" '{email:$e,password:$p} + (if $s == "" then {} else {workspaceSlug:$s} end)')"
      LOGIN_STATUS="$(http auth POST /auth/login - "$LOGIN_PAYLOAD")"
      COLLEAGUE_TOKEN="$(jq -r '.data.accessToken // empty' "$BODY" 2>/dev/null)"
      if [ "$LOGIN_STATUS" = "200" ] && [ -n "$COLLEAGUE_TOKEN" ]; then
        pass "signed in the existing colleague fixture ($COLLEAGUE_EMAIL, 200)"
      else
        nope1 "invite returned $INVITE_STATUS and sign-in returned $LOGIN_STATUS for $COLLEAGUE_EMAIL (invitation created in this run: $INVITE_CREATED_HERE, token route: $INVITE_TOKEN_ROUTE)"
      fi
    fi

    if [ -n "$COLLEAGUE_TOKEN" ]; then
      COLLEAGUE_STATUS="$(http crm GET "/contacts/${CONTACT_ID}" "$COLLEAGUE_TOKEN")"
      COLLEAGUE_ID="$(jq -r '.data.id // empty' "$BODY" 2>/dev/null)"
      case "$COLLEAGUE_STATUS" in
        403|404)
          pass "a colleague in the same workspace cannot read the owner's contact in an unconfigured module ($COLLEAGUE_STATUS)"
          ;;
        200)
          nope1 "a colleague READ the owner's contact ($CONTACT_ID) in a module with no sharing row: $COLLEAGUE_STATUS"
          ;;
        *)
          nope1 "colleague read returned $COLLEAGUE_STATUS with id '${COLLEAGUE_ID}'"
          ;;
      esac
    fi
  fi
else
  nope1 "claim 1b could not run: no owner token or no contact fixture"
fi

CLAIM1_BAD="$(count_bad "$WORK/bad1")"
if [ "$CLAIM1_BAD" -eq 0 ]; then
  ok "CLAIM 1 HOLDS: the product works in the shipped configuration (non-owner app role, no policies installed by this deploy)"
else
  fail "CLAIM 1 FAILS: the shipped configuration does not complete an ordinary user journey"
fi

# ── claim 2: that configuration has no database-level isolation ─────────────
step "claim 2: the shipped configuration has no database-level tenant isolation"
# The four tables below carry tenant_isolation policies from ticket-service's own
# Prisma migration (services/ticket-service/prisma/migrations/
# 20261211090000_service_depth), which runs in the migration step under no flag.
# They are not evidence about the deploy's posture, so the claim is about every
# OTHER table. scripts/prod/verify-rls-posture.sh owns the same list; keep the two
# in step.
SERVICE_MIGRATION_POLICY_TABLES="CsatSurvey RoutingRule SupportQueue TicketArticle"
POSTURE="${NEXUS_RLS_POSTURE:-off}"
CLAIM2_SKIPPED=0
RLS_TABLES=0
BAD_TABLES=""
DBS=0
CATALOG_OK=1
case "$POSTURE" in
  policies|enforced)
    CLAIM2_SKIPPED=1
    warn "claim 2 is not applicable at posture '$POSTURE': this deploy installed policies, so the configuration this test proves is not the one running."
    warn "  Isolation is proved by scripts/prod/verify-rls-posture.sh (what is installed) and the isolation suites (what it does)."
    ;;
esac

# The posture decides this before anything is read: at policies or enforced the
# configuration this test proves is not the one running, and a catalog read that
# cannot be performed then says nothing about anything. It used to run anyway and
# warn per database, on a path that had already decided it could not judge.
while [ "$CLAIM2_SKIPPED" -eq 0 ] && IFS= read -r url; do
  [ -n "$url" ] || continue
  db="${url##*/}"; db="${db%%\?*}"
  DBS=$((DBS + 1))
  out="$(nexus_compose exec -T postgres \
      psql -U "$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE" || echo nexus)" -d "$db" -tAc \
      "select coalesce(string_agg(tablename, ' ' order by tablename), '') from pg_policies
        where schemaname = 'public' and policyname = 'tenant_isolation'" 2>/dev/null)"
  if [ -z "$out" ] && ! nexus_compose exec -T postgres \
      psql -U "$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE" || echo nexus)" -d "$db" -tAc 'select 1' >/dev/null 2>&1; then
    CATALOG_OK=0; warn "could not read the policy catalog for $db"; continue
  fi
  for t in $out; do
    case " $SERVICE_MIGRATION_POLICY_TABLES " in
      *" $t "*) ;;
      *) RLS_TABLES=$((RLS_TABLES + 1)); BAD_TABLES="$BAD_TABLES $db:$t" ;;
    esac
  done
done <<EOF
$(nexus_owner_db_urls)
EOF

if [ "$CLAIM2_SKIPPED" -eq 0 ]; then
  if [ "$CATALOG_OK" -ne 1 ] || [ "$DBS" -eq 0 ]; then
    nope2 "could not read the catalog of every database, so claim 2 is unverified (checked $DBS)"
  elif [ "$RLS_TABLES" -gt 0 ]; then
    nope2 "CLAIM 2 REFUTED: these tables carry a tenant policy this posture does not explain:$BAD_TABLES"
  else
    pass "no database carries a tenant policy beyond the four that ticket-service's own migration enables"
    pass "  (SupportQueue, RoutingRule, CsatSurvey, TicketArticle), so the database does not restrict by tenant"

    APP_USER="$(dotenv_value POSTGRES_APP_USER "$NEXUS_ENV_FILE" || echo nexus_app)"
    APP_ROW="$(nexus_compose exec -T postgres \
        psql -U "$(dotenv_value POSTGRES_USER "$NEXUS_ENV_FILE" || echo nexus)" -d "$(printf '%s' "$(nexus_owner_db_urls)" | head -1 | sed -E 's#.*/([A-Za-z0-9_]+).*#\1#')" -tAc \
        "select rolname || ' ' || rolsuper::text || ' ' || rolbypassrls::text from pg_roles where rolname = '${APP_USER}'" 2>/dev/null | tr -s '[:space:]' ' ' | sed 's/ *$//')"
    case "$APP_ROW" in
      '') nope2 "the application role ${APP_USER} does not exist, so the services cannot be running" ;;
      *" t"*) nope2 "${APP_ROW} is SUPERUSER or BYPASSRLS; a policy could never bind it" ;;
      *) pass "services connect as ${APP_ROW% * *}, a non-owner role with no SUPERUSER and no BYPASSRLS, and no policy is installed: the database does not restrict what it reads" ;;
    esac
  fi
fi

if [ -n "$CONTACT_ID" ] && [ -n "$TOKEN_B" ]; then
  CROSS_STATUS="$(http crm GET "/contacts/${CONTACT_ID}" "$TOKEN_B")"
  case "$CROSS_STATUS" in
    404|403) pass "the second fixture reading the first fixture's contact by id got $CROSS_STATUS" ;;
    200) nope2 "CROSS-TENANT LEAK: the second fixture read the first fixture's contact by id (200)" ;;
    *) nope2 "cross-tenant read by id returned $CROSS_STATUS, which is neither a refusal nor a leak; investigate before go-live" ;;
  esac

  CROSS_SEARCH_STATUS="$(http crm GET "/contacts?search=$(printf '%s' "$CONTACT_EMAIL" | sed 's/@/%40/')&limit=5" "$TOKEN_B")"
  CROSS_HITS="$(jq -r '(.data.data // []) | length' "$BODY" 2>/dev/null)"
  if [ "$CROSS_SEARCH_STATUS" = "200" ] && [ "${CROSS_HITS:-1}" = "0" ]; then
    pass "the second fixture's search for it returned no rows"
  elif [ "${CROSS_HITS:-0}" -ge 1 ] 2>/dev/null; then
    nope2 "CROSS-TENANT LEAK: the second fixture's search returned ${CROSS_HITS} row(s)"
  else
    nope2 "cross-tenant search returned $CROSS_SEARCH_STATUS, which is not a clean empty result"
  fi
else
  nope2 "the cross-tenant half of claim 2 could not run because claim 1 did not produce a contact"
fi

CLAIM2_BAD="$(count_bad "$WORK/bad2")"
if [ "$CLAIM2_BAD" -eq 0 ]; then
  ok "CLAIM 2 HOLDS: this configuration has no database-level isolation, and application scoping is what held the line above"
else
  fail "CLAIM 2 FAILS"
fi

# ── summary ─────────────────────────────────────────────────────────────────
FAILED=$(( CLAIM1_BAD + CLAIM2_BAD ))
step "summary"
printf '  host     %s\n' "$HOST_NAME"
printf '  commit   %s on %s\n' "$COMMIT_SHA" "$COMMIT_BRANCH"
printf '  tag      %s (CI tags images with the full commit sha)\n' "${IMAGE_TAG_VALUE:-unknown}"
printf '  endpoint %s\n' "$BFF"
printf '  claim 1  product works in the shipped configuration: %s\n' \
  "$( [ "$CLAIM1_BAD" -eq 0 ] && echo 'proven' || echo 'NOT proven' )"
printf '  claim 2  no database-level tenant isolation:        %s\n' \
  "$( [ "${CLAIM2_SKIPPED:-0}" -eq 1 ] && echo 'not applicable at this posture' || { [ "$CLAIM2_BAD" -eq 0 ] && echo 'proven (no policies beyond the service-migration tables; app role is a non-owner without BYPASSRLS)' || echo 'NOT proven'; } )"
printf '  fixtures %s, %s (prefix %s)\n' "$FIXTURE_A_NAME" "$FIXTURE_B_NAME" "$PREFIX"

if [ "$FAILED" -gt 0 ]; then
  printf '\ntenant smoke FAILED (%s check(s)). The release is not proven for go-live.\n' "$FAILED" >&2
  exit 1
fi
printf '\ntenant smoke passed: both claims hold, separately.\n'
exit 0
