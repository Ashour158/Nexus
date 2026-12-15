# Post-launch list

Work that is real, is not on Thursday's path, and would be lost if it only lived in a conversation. Each entry says what it is, why it was not fixed now, and what would make it bite.

## The `module as never` casts in the record-sharing guard

`services/crm-service/src/lib/record-sharing-guard.ts` passes the module name to `loadRecordForAccess`, `canAccessRecord` and `loadRecordForAccess`'s sibling calls as `module as never`. That cast is what let the string `activitie` - produced by singularising `activities` with `slice(0, -1)` - past TypeScript and into a `default: return null`, which became a 404 on every `/api/v1/activities/:id` read, for the owner as well as for a refused caller. The map in #330 is the repair; the cast is the defect. Three casts in one file is small in lines and not small in what removing them would surface, which is why it is here rather than in that PR.

## The caddy 443 bind failure on a cold-start host

On 2026-12-15 a cold start gate at `ac4572f8` failed with `failed to bind host port 0.0.0.0:443/tcp: address already in use` and the gate could not say who held the port. The same head passed on a re-run, and the gate now writes `ss -lntp` and `docker ps -a` before the start and after a failed one (#326). One occurrence, not reproducible, holder unnamed. If it recurs the log names the holder; if it does not, it was one bad VM.

## Not the same list

Open decisions and in-flight work live in the PRs that carry them, not here. This file is for defects that are understood, not being fixed tonight, and would otherwise be rediscovered from a green test.
