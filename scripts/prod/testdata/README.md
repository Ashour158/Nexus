# tenant-smoke harness

Test scaffolding for `scripts/prod/tenant-smoke.sh`. It is not part of the
deploy: nothing in `deploy.sh` or the runbook runs it, and it needs no host, no
Docker, no database and no network.

```sh
scripts/prod/testdata/tenant-smoke-harness.sh            # all eight cases
scripts/prod/testdata/tenant-smoke-harness.sh --verbose  # also print each run
scripts/prod/testdata/tenant-smoke-harness.sh --keep     # keep the work dir
```

Needs `bash`, `python3` and `curl`. Exits non-zero if any case does not behave as
described, so it can gate a change to the smoke test itself.

## Why it exists

The tenant smoke test is what tells a deploy whether the release works and
whether the configuration it ships has database-level isolation. A smoke test
that cannot fail is worse than none: it reports green because it never really
ran. This harness proves the smoke test passes when it should and fails, in the
right way, in each situation where it must.

## The cases

| # | Case | What must happen |
|---|---|---|
| 1 | first run on an empty stack | creates both fixture workspaces once, both claims proven, exit 0 |
| 2 | second run on the same stack | signs in and reuses the fixtures, creates nothing; the stack's counters are identical before and after |
| 3 | cross-tenant leak in the stub | claim 2 fails, claim 1 still holds, exit 1 |
| 4 | row-level security present in the catalog | claim 2 is reported REFUTED, not reinterpreted, exit 1 |
| 5 | API unreachable | both claims fail and claim 1 is not reported as proven, exit 1 |
| 6 | ambiguous fixture lookup | fails loudly, creates no rows, exit 1 |
| 7 | fixture credential does not match | fails with the credential message, exit 1 |
| 8 | no credential configured | stops before calling anything, non-zero exit |

Case 2 is the one that protects production: a smoke test that created a fresh
pair of fake tenants on every deploy would fill a real database with them, and
nobody would ever delete them.

Case 5 exists because a failure raised inside a command-substitution subshell is
easy to lose. Without the file-based counters in the smoke test, a dead API
reported claim 1 as proven.

## How the stub works

`stub-stack.py` is a small HTTP server implementing just the endpoints the smoke
test calls: workspace lookup, register, login, accounts list/create, contacts
list/create/read. `bin/docker` stands in for `docker compose`: `config` prints a
compose file whose `DATABASE_URL`s give the smoke test three databases to check,
and `exec ... psql ...` answers the catalog queries.

Knobs, all by environment variable:

| Variable | Effect |
|---|---|
| `LEAK=1` | the second tenant can read the first tenant's records (case 3) |
| `AMBIG=1` | a fixture email ends up with two workspaces (case 6) |
| `STUB_RLS_TABLES=<n>` | the catalog reports `n` tables with row-level security enabled (case 4) |

The harness starts a fresh stub per case on a free port and stops it afterwards,
so cases cannot leak state into each other. Case 1 keeps its stub running for
case 2 on purpose.

## When the smoke test changes

Run the harness before changing `scripts/prod/tenant-smoke.sh`, and add a case
for any new way the test can fail. A verdict the harness cannot make fail is a
verdict nobody should trust.
