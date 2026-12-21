# Nexus: real-user walkthrough with a full sales team (2026-12-21)

**Build tested:** `main` at `5b7700a8`, production build (`next start`), with 20 services running natively in a cloud container. Port 13100 on your own machine could not be reached from here. Your local copy may behave differently (see finding B1).

**Team simulated (workspace "Acme Robotics"):**
- Sara: admin (SUPER_ADMIN)
- Victor: VP
- Maya: sales manager
- Adam and Alicia: account executives (AEs)
- Sam: SDR
- Fiona: finance
- Omar: an external buyer using the portal

**Flow driven through the UI with Playwright:** signup → onboarding → invite team → SDR works leads → convert → AE builds pipeline → quote → discount approval → PDF → send → buyer accepts in portal → finance converts to order. Screenshots: 108.

**Bottom line:** the screens look like a serious CRM, and some of the underlying parts are solid: approval→quote sync over Kafka, the quote math, the portal attestation from #420, and the record-sharing policy design. But a brand-new workspace cannot complete the core sales loop without database or API edits. I hit **8 hard blockers** before a single deal could be quoted and accepted.

---

## A. Blockers: the sales loop cannot complete

| # | Who hits it | What happens | Root cause |
|---|---|---|---|
| A1 | Buyer | **The customer portal link redirects the buyer to `/login`.** No customer can ever view or accept a quote. | The middleware only treats `/portal/<cuid>` as public (`apps/web/src/middleware.ts`, `PUBLIC_PORTAL_TOKEN = /^\/portal\/c[0-9a-z]{24}\/?$/`). But `services/portal-service/src/services/portal.service.ts:237` mints tokens with `randomUUID()`. When I rewrote the token to cuid shape in the DB, the portal worked end to end. |
| A2 | Everyone | **No deal can be created or moved into any default stage**: 422 "closeDate is required". The UI shows only "Request failed with status code 422". Lead conversion with "Create deal" fails the same way. | `workspace-provision.service.ts:89-92` seeds `requiredFields: ['amount','closeDate',…]`, but the Deal field is named `expectedCloseDate`. The stage editor can't edit `requiredFields`, so an admin can't fix it either. |
| A3 | AE / SDR | **Reps cannot create deals in the UI.** New Deal shows "Failed to load: users", and the Owner field gives "Invalid cuid". Owner pickers everywhere are empty, and tasks and deals show raw user IDs. | The SALES_REP role lacks `users:read`, so `/bff/auth/users` returns 403. |
| A4 | Manager / Finance | **Approvals are unusable by anyone except admins.** Maya (the approver on the policy) can't see her queue or approve. | `approval-service/src/routes/requests.routes.ts`: list/mine/get require `settings:read` and approve/reject require `settings:update`. I gave SALES_MANAGER those permissions as a test hack to continue. |
| A5 | Admin | **MANAGER and ROLE approval steps never resolve.** Only a USER step with a pasted raw user ID works. | `approver-resolver.ts` calls `/internal/users/:id/manager` and `/internal/users/by-role`, and auth implements neither (only `/:id/reports`, `internal.routes.ts:173`). Also, the `AUTH_SERVICE_URL` default is `localhost:3001` (the CRM port), and docker-compose doesn't set it for approval-service. |
| A6 | AE | **Submitting a quote in a new workspace returns 500**, shown as "Request failed with status code 500". | The workspace has no default approval policy ("No matching policy"), and the 500 isn't turned into a message a user can act on. |
| A7 | Admin / team | **Invites never deliver credentials.** The UI says "Invitation sent". In reality an active user is created with a temp password and no email is sent. The only way in is an admin "Reset password", and every temp password ends in `9aZ`. | Both invite UIs (onboarding, and Settings › Users `settings/users/page.tsx:322`) call the legacy `/users/invite` (`use-users.ts:104`). The real `/invitations` hook (`use-users.ts:130`) is unused. `mustChangePassword` is returned by auth (`session-auth.ts:494`) but never read by the web app. |
| A8 | SDR / Manager | **Leads can't be converted after auto-routing.** Convert stays disabled, and there is no UI to assign an owner. | The Convert button requires `ownerId && !needsAssignment` (`leads/[id]/page.tsx:166-172`). With no territories, auto-route leaves `needsAssignment=true`. Only `PATCH ownerId` via the API clears it. |

## B. High: team management, trust and setup

- **B1. The dev-mode auth bypass is opt-out, not opt-in.**
  - Under `NODE_ENV=development`, `DevAuthBootstrap` (`apps/web/src/app/providers.tsx:80-115`) replaces real sessions with a fake admin on tenant `default`, unless `NEXT_PUBLIC_DEV_AUTH_BYPASS=false`.
  - Symptoms: 409 "workspace changed" during onboarding, and mock "dev preview" data.
  - In dev, `api-client.ts:23` also points the CRM client at `localhost:3000`, which is the auth-service port.
  - **If your 127.0.0.1:13100 runs `next dev`, you are probably looking at this, not your real data.**
- **B2. Manager team scope breaks on single records.**
  - What works: Maya can *list* the team's tasks ("All team tasks").
  - What fails: reassigning Alicia's task returns **403 "You do not have read access to this record"**. Opening a rep's lead activities or notes fails the same way.
  - So the #420 reassignment fix can't be used by managers.
  - Root cause: the HTTP read guard `services/crm-service/src/lib/record-sharing-guard.ts:127` and `parentSharingRefusal` (`:177`) call `canAccessRecord` **without `subordinateIds`**, so the hierarchy rule (`sharing.ts:250`) never fires. The write guard does pass them, but the read hook runs first.
- **B3. No sales role can use notes.** Only SUPER_ADMIN (`*`) has `notes:*`, so notes return 403 for every sales user. Metadata layout resolution and `/bff/metadata/custom-modules` also return 403 for non-admins.
- **B4. Only admins can share the portal link.** The rule is `canShare = customerVisible && hasPermission('settings:update')` (`quotes/[id]/page.tsx:231`), so the AE who owns the quote can't share it.
- **B5. Every new user is sent to `/onboarding`.** Reps and finance users then see 403 "Couldn't load setup" (`/api/onboarding` returns 403).
- **B6. Onboarding's pipeline step fails by default.** Its default name, "Sales Pipeline", already exists after signup, giving 409 "Pipeline with this name already exists".
- **B7. Quote PDF generation fails silently** when Chromium isn't at the default path (`CHROMIUM_PATH || '/usr/bin/chromium-browser'`). You get a 500 and no message. Check the image ships Chromium where the code expects it.
- **B8. Sessions die under normal use.**
  - Every page load rotates the refresh token, so parallel tabs or requests trip reuse detection. I lost sessions to 401 four times during the run.
  - When that happens, pages say **"You do not have permission to view quotes / create deals"** instead of "session expired".
- **B9. Buyer acceptance doesn't move the deal.**
  - After Omar accepted and Fiona converted the quote to an order, "Nile Foods – Palletizing cells" is still **Negotiation / OPEN**.
  - No invoice was created, and the order page shows raw IDs (`CONTACT cmxx…`, `Product cmxx…`).
  - Also: the default pipeline has no Closed Lost stage, and the stage editor can't add won/lost stages.

## C. Medium: UX and data quality the team would complain about

- **Approval review screen** shows only IDs: no amount, discount, margin or customer. An approver is approving blind.
- **Quote builder:**
  - Reps can override unit price freely.
  - The margin figure is stale ($41,250).
  - The pricing step shows Tax $0, while review shows $226,875 including tax.
  - A phantom 5% discount appears on the installation line.
  - There are two overlapping approval UIs ("Submit for approval" and DRQ), and a "DRQ APPROVED" badge sits next to "No discount request submitted".
  - After acceptance the quote went from v3 to v6/v7, and the page asks to render a new package.
- **"Send quote"** has no confirmation and no preview of the recipient.
- **Leads:**
  - Lead "Code" shows "-".
  - Status stays NEW after a logged connected call.
  - Call duration is entered in seconds.
  - There is no lead edit page.
- **Deals:**
  - The list's "Next step" shows a meeting that already happened.
  - The timeline reads "system changed stageId cmxx…" (raw IDs, and the actor is "system").
  - The Owner column shows "—" for reps.
- **Time zones:** the task tab shows UTC while the dashboard says "Cairo time".
- **User detail page `/settings/users/[id]`:**
  - Not linked from the users list.
  - The title is a raw cuid, and the cards are dark with unreadable text.
  - The Role (admin/manager/ae/sdr) and Tenant 1/2 selects are mock values.
  - Only the Manager select works.
- **Navigation:** `/pipeline` in the main nav is a stage-admin page (Up/Down buttons), and reps can see it.
- **Forecast:** shows "Base currency unavailable / Unavailable" even for a USD-only tenant, and `weighted-pipeline` returns 500. *Partly my environment: analytics-service needs ClickHouse, which I didn't run. Re-check on your stack.*
- **New workspaces** come with 3 sample deals assigned to the admin ($69.5k), mixed into real pipeline totals.

## D. Polish

- The cookie banner keeps coming back.
- The invite modal has no `role="dialog"`.
- Onboarding inputs aren't associated with their labels.
- Error toasts show raw axios strings ("Request failed with status code …") throughout.

## What worked well

- Signup and workspace provisioning; the dashboard's pipeline-by-stage, expected-closes and needs-attention views.
- The manager and VP dashboard rollup by owner.
- Quote math in the portal and PDF (gross → line discount → tax → total all reconcile).
- Approval → quote APPROVED sync over Kafka.
- **#420 verified:** buyer acceptance stores signer name and title in `PortalAuditLog.attestation`. One caveat: through the BFF the audit records `ipAddress 127.0.0.1` and `userAgent "node"`, not the buyer's real values, which weakens the evidence. Forward `x-forwarded-for` and `user-agent`.
- Finance can convert an accepted quote to an order.

## Workarounds I applied to get through (container only, nothing committed)

- Renamed `closeDate` to `expectedCloseDate` in stage `requiredFields`.
- Gave SALES_MANAGER `settings:read`/`settings:update`.
- Set lead owners via the API.
- Rewrote the portal token to cuid shape.
- Symlinked Chromium.
- Installed `xlsx` locally, because `cdn.sheetjs.com` is blocked here.
- Added `/etc/hosts` entries for the compose service names.

## Suggested fix order

1. A1 portal token regex/minting
2. A2 `closeDate` key
3. A3 + B3 role permissions (`users:read`, `notes:*` for sales roles)
4. A4 approval route permissions (use approval-specific permissions, not `settings:*`)
5. B2 pass `subordinateIds` in the read guards
6. A5 implement the manager and by-role internal endpoints, and wire `AUTH_SERVICE_URL`
7. A7 switch to `/invitations` and honour `mustChangePassword`
8. A8 lead assign UI
9. A6 seed a default approval policy and map 500s to readable messages
10. B1 make the dev bypass opt-in

Items 1–5 are small, contained patches.
