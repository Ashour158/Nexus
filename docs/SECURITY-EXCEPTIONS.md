# Dependency security review

Reviewed 17 December 2026 against the release tree based on `a86adc11`. No critical or high dependency exception is in use. The prior pilot exceptions for Fastify, Next.js, Vitest and Vite are retired.

## Evidence

| Check | Scope | Result |
| --- | --- | --- |
| GitHub Dependabot | 51 critical and 293 high open alerts on the default branch | 0 matching vulnerable ranges on this candidate |
| npm advisory bulk check | Public package names and versions resolved across the workspace and native mobile lockfiles | 0 critical or high |
| Trivy 0.70.0, refreshed vulnerability database | Workspace including development dependencies | 0 critical, 0 high, 47 medium, 7 low |
| Trivy without development dependencies | Workspace | 0 critical, 0 high, 39 medium, 5 low |
| Trivy with and without development dependencies | Native mobile | 0 findings |

The comparison includes the declared ranges for each affected manifest and every locked version of each flagged package. Repeated advisories across services count as separate alerts. GitHub manages the alert state on the default branch. A release branch push alone leaves that state unchanged.

See the [current Trivy findings](security/Nexus-Dependency-Triage.csv) for the medium and low items. Counts cover dependencies in the two lockfiles. Container operating system packages, deployment configuration and production service exposure require separate assessment.

## Migration decisions

- Fastify 5.12.10 and matching plugins replace Fastify 4. Request validation and tenant checks remain enabled. Verify the trusted proxy settings for the deployment using the [edge controls](security/EDGE-CONTROLS.md).
- Zod 4.6.7 addresses [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). The PATCH compatibility tests cover omission of fields with defaults. Existing request limits remain in force.
- Both PDF services use Puppeteer 26.2.0 with system Chromium, removing the dependency on `extract-zip`. Service and web images use Node 24.
- Reporting directly references the official SheetJS 0.20.3 tarball with SHA-512 integrity in the lockfile. The registry release 0.18.5 remains unsuitable.
- The storage client uses a patched `query-string@7.1.3` to read the default export of `decode-uri-component@0.5.1`. Recheck encoded object names when updating MinIO and remove the patch once its parser handles the new export.
- The candidate retains Next.js 15.5.31, Vitest 3.2.7 and Vite 6.4.6. It updates Nodemailer, GraphQL Yoga, OpenTelemetry, Axios, editor packages and affected transitive dependencies. No vulnerability IDs were suppressed.

## Regression checks

The local production build, 432 web tests, 23 browser scenarios with API fixtures and both PostgreSQL core-loop scenarios passed. The first non-web workspace run had five failing suites and 216 skipped tests. The affected suites passed on rerun, including the mesh key tests in Linux. Separate service and database runs covered the skips. Both PDF service images rendered a PDF without network access.

One standalone test outside the workspace still fails. The API contract package expects the retired `deals-service` directory. The same failure reproduced on `a86adc11`. All 1,474 method and path pairs found by the repository route scanner were unchanged and the compatibility check passed for all five OpenAPI files. Reconcile the old Deals contract with the active CRM and Finance APIs before relying on it for client generation.

## Rechecking

Install with `pnpm install --frozen-lockfile` under Node 24 and the repository's pinned pnpm. Run the following against a directory containing copies of both lockfiles in their original relative locations, once with and once without `--include-dev-deps`.

```sh
trivy fs --scanners vuln --include-dev-deps --severity HIGH,CRITICAL --exit-code 1 "$LOCKFILE_DIRECTORY"
```

Refresh the open Dependabot list after the change reaches the default branch. Investigate every remaining or newly reported critical or high finding before release. Rebuild and scan deployable images separately.
