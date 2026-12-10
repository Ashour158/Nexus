#!/usr/bin/env bash
# =============================================================================
# Which tenant-isolation posture a database gets. Sourced, never executed.
#
# One place answers this question, because the deploy, the apply step and the
# gate all need the same answer and three copies of the rule is how the answer
# drifts. Both scripts source this file; neither re-implements it.
#
# Resolution order, first match wins:
#   1. an explicit suffix on the database itself: --database URL=POSTURE
#   2. a line in the posture file: "<posture> <database name>"
#   3. the default posture for the run: --posture, or NEXUS_RLS_POSTURE
#   4. nothing, and the caller refuses rather than guessing
#
# The posture file is keyed on the DATABASE NAME (nexus_crm), not on the URL:
# a name is stable, readable, and does not drag a password into a config file.
# =============================================================================

POSTURE_VALUES="off role-only policies enforced"

posture_valid() {
  case " $POSTURE_VALUES " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# postgresql://user:pw@host:5432/nexus_crm?schema=public -> nexus_crm
db_name_from_url() {
  local url="${1%%\?*}"
  printf '%s' "${url##*/}"
}

declare -A POSTURE_BY_DB=()

# posture_load_file FILE
# Fills POSTURE_BY_DB from "<posture> <database name>" lines. Returns non-zero
# on a line it cannot read, naming the line: a posture file that half-parses is
# worse than one that refuses, because the databases it skipped would silently
# fall back to the default.
posture_load_file() {
  local file="$1" line posture db
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | tr -s ' \t' '  ' | sed -e 's/^ *//' -e 's/ *$//')"
    [ -n "$line" ] || continue
    posture="${line%% *}"
    db="${line#* }"
    if [ "$db" = "$line" ] || [ -z "$db" ]; then
      printf 'ERROR: %s: "%s" is not "<posture> <database name>"\n' "$file" "$line" >&2
      return 1
    fi
    if ! posture_valid "$posture"; then
      printf 'ERROR: %s: "%s" is not one of: %s\n' "$file" "$posture" "$POSTURE_VALUES" >&2
      return 1
    fi
    case "$db" in
      */*|*:*|*' '*|*'='*)
        printf 'ERROR: %s: "%s" must be a database name (nexus_crm), not a URL or a key=value\n' "$file" "$db" >&2
        return 1
        ;;
    esac
    if [ -n "${POSTURE_BY_DB[$db]:-}" ]; then
      printf 'ERROR: %s: %s is listed twice (%s, %s); one database, one posture\n' \
        "$file" "$db" "${POSTURE_BY_DB[$db]}" "$posture" >&2
      return 1
    fi
    POSTURE_BY_DB[$db]="$posture"
  done < "$file"
}

# posture_split ARG
# Splits a --database argument into "<url>\t<posture>", with an empty posture
# when the argument is a plain URL. Only looks for =POSTURE before any query
# string, so a URL carrying ?schema=public is not mistaken for a posture.
posture_split() {
  local arg="$1" base query tail suffix
  base="${arg%%\?*}"
  query=""
  [ "$base" != "$arg" ] && query="?${arg#*\?}"
  tail="${base##*/}"
  case "$tail" in
    *=*)
      suffix="${base##*=}"
      if posture_valid "$suffix"; then
        printf '%s\t%s' "${base%=*}$query" "$suffix"
        return 0
      fi
      printf 'ERROR: "%s" ends in =%s, which is not a posture (one of: %s).\n' \
        "$arg" "$suffix" "$POSTURE_VALUES" >&2
      printf '       A URL with its own query string is fine; the =POSTURE form is only read before the ?.\n' >&2
      return 1
      ;;
  esac
  printf '%s\t' "$arg"
}

# posture_for URL EXPLICIT DEFAULT
# Prints the posture for one database, or fails with the reason it cannot.
posture_for() {
  local url="$1" explicit="$2" default="$3" db
  if [ -n "$explicit" ]; then
    printf '%s' "$explicit"
    return 0
  fi
  db="$(db_name_from_url "$url")"
  if [ -n "${POSTURE_BY_DB[$db]:-}" ]; then
    printf '%s' "${POSTURE_BY_DB[$db]}"
    return 0
  fi
  if [ -n "$default" ]; then
    printf '%s' "$default"
    return 0
  fi
  printf 'ERROR: no posture for database %s: give --posture, --database URL=POSTURE,\n' "$db" >&2
  printf '       or a "%s <posture>" line in the posture file.\n' "$db" >&2
  return 1
}
