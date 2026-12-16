#!/usr/bin/env bash
# Generate the mesh signing keys on the host that will use them.
#
# One RSA-2048 keypair per issuing service. The private key is a file, owned by
# the uid its container runs as (read from the service's Dockerfile) and mode 0600, mounted read-only into that one
# container. It is never an environment variable (docker inspect, the process
# table and crash dumps would show it) and no value is ever printed. The public
# halves go into one JWKS document whose key ids are the service names, which is
# what verifyMeshCapabilityToken binds a token's `iss` to.
#
#   scripts/prod/mesh-keys.sh --out /etc/nexus/mesh
#   scripts/prod/mesh-keys.sh --out /etc/nexus/mesh --issuers "finance-service reporting-service"
#
# Additive and idempotent: a service that already has a key keeps it, a new
# issuer gets one, and jwks.json is rebuilt from every key present. Rotating a key
# is deliberate work (delete the file, rerun, and publish the old public key under
# `<service>:<n>` until tokens signed with it expire), so this script never does it.
#
# Layout under --out:
#   keys/<service>.pem   private key, 0600, owner --uid   (one per issuer)
#   jwks.json            public keys, 0644                (served at MESH_JWKS_URL)
#
# Exit codes: 0 done, 1 refused or failed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${NEXUS_MESH_DIR:-/etc/nexus/mesh}"
ISSUERS=""
SERVICE_UID="${NEXUS_MESH_KEY_UID:-1001}"
SERVICE_GID="${NEXUS_MESH_KEY_GID:-$SERVICE_UID}"

say() { printf '%s\n' "$*" >&2; }
die() { say "mesh-keys: $*"; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --issuers) ISSUERS="${2:-}"; shift 2 ;;
    --uid) SERVICE_UID="${2:-}"; SERVICE_GID="$SERVICE_UID"; shift 2 ;;  # fallback when a Dockerfile names no uid
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

command -v openssl >/dev/null 2>&1 || die "openssl is required"
case "$OUT" in /*) ;; *) die "--out must be an absolute path" ;; esac
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
case "$OUT" in "$REPO_ROOT"/*) die "refusing to write private keys inside the repository ($OUT)" ;; esac

if [ -z "$ISSUERS" ]; then
  ISSUERS="$("$HERE/mesh-issuers.sh" "$REPO_ROOT" | tr '\n' ' ')"
fi
[ -n "${ISSUERS// /}" ] || die "no issuers: pass --issuers or run from a checkout with services/"

# The name becomes a file name and a key id, and a ':' in it would collide with
# the rotation suffix, so it is restricted rather than escaped.
for s in $ISSUERS; do
  case "$s" in
    *[!a-z0-9-]*|-*|"") die "issuer name '$s' is not lowercase letters, digits and dashes" ;;
  esac
done

umask 077
mkdir -p "$OUT/keys"
chmod 700 "$OUT" "$OUT/keys"

# The uid a service's container runs as, read from its Dockerfile, so the key file
# is readable by that container and by nothing else. Falls back to --uid.
uid_for() {
  local df="$REPO_ROOT/services/$1/Dockerfile" u=""
  if [ -f "$df" ]; then
    u="$(sed -n 's/^USER[[:space:]]\{1,\}\([0-9]\{1,\}\)\(:[0-9]\{1,\}\)\{0,1\}[[:space:]]*$/\1/p' "$df" | tail -1)"
    [ -n "$u" ] || u="$(sed -n 's/.*adduser.*--uid \([0-9]\{1,\}\).*/\1/p' "$df" | head -1)"
  fi
  printf '%s' "${u:-$SERVICE_UID}"
}

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

made=0; kept=0
for s in $ISSUERS; do
  key="$OUT/keys/$s.pem"
  if [ -e "$key" ]; then
    kept=$((kept + 1))
  else
    tmp="$(mktemp "$key.XXXXXX")"
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$tmp" 2>/dev/null
    chmod 600 "$tmp"
    mv "$tmp" "$key"
    made=$((made + 1))
  fi
  if [ "$(id -u)" -eq 0 ]; then
    u="$(uid_for "$s")"
    chown "$u:$u" "$key"
  fi
done
[ "$(id -u)" -eq 0 ] || say "mesh-keys: not root, so key files are owned by $(id -un), not the services' uids; containers will not be able to read them"

# Public halves. The PKCS#1 DER of a 2048-bit public key is 270 bytes: 9 bytes of
# header, the 256-byte modulus, then 02 03 01 00 01 (exponent 65537). The shape is
# checked rather than assumed, because a wrong slice here would publish a key that
# verifies nothing and look fine.
jwks_tmp="$(mktemp "$OUT/jwks.json.XXXXXX")"
{
  printf '{"keys":['
  first=1
  for key in "$OUT"/keys/*.pem; do
    [ -e "$key" ] || continue
    s="$(basename "$key" .pem)"
    der="$(mktemp)"
    openssl rsa -in "$key" -RSAPublicKey_out -outform DER -out "$der" 2>/dev/null
    [ "$(wc -c < "$der" | tr -d ' ')" = 270 ] || { rm -f "$der"; die "$s: public key is not RSA-2048"; }
    [ "$(tail -c 5 "$der" | od -An -tx1 | tr -d ' \n')" = 0203010001 ] || { rm -f "$der"; die "$s: public exponent is not 65537"; }
    n="$(tail -c +10 "$der" | head -c 256 | b64url)"
    rm -f "$der"
    [ "$first" -eq 1 ] || printf ','
    first=0
    printf '{"kty":"RSA","use":"sig","alg":"RS256","kid":"%s","n":"%s","e":"AQAB"}' "$s" "$n"
  done
  printf ']}\n'
} > "$jwks_tmp"
chmod 644 "$jwks_tmp"
mv "$jwks_tmp" "$OUT/jwks.json"

total=$(find "$OUT/keys" -name '*.pem' | wc -l | tr -d ' ')
say "mesh-keys: $made generated, $kept kept, $total published in $OUT/jwks.json"
say "mesh-keys: private keys are in $OUT/keys (mode 0600); no value was printed"
