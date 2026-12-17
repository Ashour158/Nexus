# Dependency security review

Reviewed 17 December 2026 against the release tree based on `86ea801a`. No dependency exceptions are in use. The prior pilot exceptions for Fastify, Next.js, Vitest and Vite are retired.

## Evidence

| Check | Scope | Result |
| --- | --- | --- |
| GitHub Dependabot | 625 open alerts on the default branch (51 critical, 293 high, 226 medium, 55 low) | 0 matching vulnerable ranges on this candidate |
| npm advisory bulk check | Public package names and versions resolved across the workspace and native mobile lockfiles | 0 findings |
| Trivy 0.70.0, refreshed vulnerability database | Workspace including development dependencies | 0 findings |
| Trivy without development dependencies | Workspace | 0 findings |
| Trivy with and without development dependencies | Native mobile | 0 findings |

The comparison includes the declared ranges for each affected manifest and every locked version of each flagged package. Repeated advisories across services count as separate alerts. GitHub manages the alert state on the default branch. A release branch push alone leaves that state unchanged.

The [resolution log](security/Nexus-Dependency-Triage.csv) maps each previous medium and low finding to the current versions or removal of the dependency. Identical rows from repeated dependency paths are consolidated. Counts cover dependencies in the two lockfiles. Container operating system packages, deployment configuration and production service exposure require separate assessment.

## Migration decisions

- Fastify 5.12.10 and matching plugins replace Fastify 4. Request validation and tenant checks remain enabled. Verify the trusted proxy settings for the deployment using the [edge controls](security/EDGE-CONTROLS.md).
- Zod 4.6.7 addresses [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). The PATCH compatibility tests cover omission of fields with defaults. Existing request limits remain in force.
- Both PDF services use Puppeteer 26.2.0 with system Chromium, removing the dependency on `extract-zip`. Service and web images use Node 24.
- Reporting directly references the official SheetJS 0.20.3 tarball with SHA-512 integrity in the lockfile. The registry release 0.18.5 remains unsuitable.
- The storage client uses a patched `query-string@7.1.3` to read the default export of `decode-uri-component@0.5.1`. Recheck encoded object names when updating MinIO and remove the patch once its parser handles the new export.
- The MinIO patch adapts both its CommonJS and ESM notification readers to the streaming parser in `stream-json` 3.9.0. Check split UTF-8 records and heartbeat messages before removing it.
- PostHog and Sentry updates removed obsolete OpenTelemetry dependency chains. The data service no longer declares the unused `csv-parse` package.
- Next.js stays at 15.5.31. Vitest 4.1.12 uses projects in `vitest.config.ts` with Vite 6.4.6. The projects include contract checks, domain tests, ticketing and the reporting integration suite.

## API coverage

The historical [Deals v1 document](openapi/deals.v1.yaml) records how its retired operations map to current services. Use the [CRM deals](openapi/crm-deals.v1.yaml) and [Finance quotes](openapi/finance-quotes.v1.yaml) contracts for active routes. The API contract tests compare the documented operations with the routes the services register. Run them with `pnpm --dir packages/api-contract test` and run `node scripts/check-openapi-diff.mjs origin/main` for backward compatibility.

## Rechecking

Install with `pnpm install --frozen-lockfile` under Node 24 and the repository's pinned pnpm. Run the following against a directory containing copies of both lockfiles in their original relative locations, once with and once without `--include-dev-deps`.

```sh
pnpm audit
trivy fs --scanners vuln --include-dev-deps --exit-code 1 "$LOCKFILE_DIRECTORY"
```

Refresh the open Dependabot list after the change reaches the default branch. Investigate every remaining or newly reported finding before release. Rebuild and scan deployable images separately.
