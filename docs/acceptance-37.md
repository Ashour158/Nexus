# CRM and Desk acceptance review 37

Release remains on hold. This is a work ledger, not a certificate of acceptance. The user's localhost preview runs a different checkout. The pilot was not upgraded.

## Six workstreams

1. Record controls and administration cover 1, 2, 7 and 30–34.
2. Sales records and field work cover 5, 6 and 15–19.
3. Commerce covers 8–10, 13, 14 and 20–23.
4. Decision support covers 3, 11, 12, 24 and 25.
5. Data exchange and automation cover 4, 26 and 27.
6. Support covers 28, 29 and the Service access portion of 34.

| # | Priority | Area | Candidate status | Outstanding evidence or work |
|---|---|---|---|---|
| 1 | P0 | Record references and archiving | Super-admin numbering controls and validation|Prove atomic allocation and archive retrieval across every record type and import |
| 2 | P1 | Technical fields | Workflow event editor hides raw sample JSON under developer tools|Review other configuration, journey and task screens for raw IDs and technical inputs |
| 3 | P1 | Dashboards | Personal monthly, quarterly and annual progress with forecast link|Validate role-specific drill-downs and redesign remaining dashboards |
| 4 | P1 | Imports | Shared migration samples and new catalog import|Exercise each entry point with invalid files, corrections and duplicate retries |
| 5 | P1 | Individual and business leads and contacts | Individual or business flow, account selection and creation|Verify conversions and account access across roles |
| 6 | P1 | Deal documents and quotes | Linked quote navigation|Prove automatic links, file permissions, versions and downloads |
| 7 | P0 | Quote numbering | Super-admin control over starting number and sequence advancement|Exercise concurrent generation and retired numbers on migrated tenants |
| 8 | P0 | Discount requests (DRQ) | Standalone discount request workspace and commercial validation|Approve, reject, resubmit and reconcile actual quote totals |
| 9 | P1 | Quote template editing | Designer checks and version selection|Validate edited outputs against approved buyer documents |
| 10 | P1 | Quote workspace | Buyer, deal, line and template context in quote creation|Verify multi-currency taxes and long quotes in browser |
| 11 | P0 | Forecast | Authenticated forecast reads and failure handling|Reconcile rep, manager and finance totals against live deals |
| 12 | P0 | Planning and quotas | Personal ledger and database-tested quota editing|Verify full plan lifecycle and employee visibility after transfers |
| 13 | P0 | RFQ | Account-linked multi-line RFQ with quantities and totals|Verify buyer submission, award and conversion |
| 14 | P1 | DOCX and PDF templates | Editable DOCX export with limited import|PDF import, rich tables, headers, images and layout fidelity remain open |
| 15 | P0 | Contact reassignment | Contact reassignment and permission checks|Prove old and new owner visibility after reload |
| 16 | P1 | Contact creation | Full-page new contact and business context|Check duplicate rules, custom fields and keyboard flow |
| 17 | P1 | Activities | Visit details and coworker selection|Prove timezone handling, consent and device capture |
| 18 | P1 | Activity completion | Arrival timestamps, completion validation and edit gateway|Test real device check-in and checkout with location refused and allowed |
| 19 | P1 | Event attendees | Participant selection|Validate distribution groups, duplicates and invitation delivery |
| 20 | P1 | Product catalog | Catalog intake and existing product editor|Sales windows, per-currency pricing and product lifecycle still need work |
| 21 | P1 | Product import and kits | CSV and workbook product intake|Verify kits, group imports, pricing and component availability |
| 22 | P0 | Invoices and subscriptions | Invoice and billing navigation|Prove reliable order conversion, retries, recurring charges and cancellation |
| 23 | P0 | Contracts | Account, currency, product and clause controls|Verify creation, owners, warnings and renewal |
| 24 | P0 | Report builder | Authenticated saved-report list and retry|Run builder, save, reopen, authorize, export and schedule |
| 25 | P1 | Analytics depth | Personal attainment only|Validate analytics completeness, permissions, freshness and totals |
| 26 | P1 | Workflow automation | Destination-stage rule and structured preview|Publish and replay matching and nonmatching events with action evidence |
| 27 | P1 | Journey automation | No new journey implementation|Test branching, waiting, suppression, re-entry, delivery and audit |
| 28 | P0 | Ticket creation and routing | Full-page CRM intake with linked customer and queue handoff|Verify actual queue routing and Desk visibility independently |
| 29 | P1 | SLA policies | Existing Desk timers only|Build and test complete calendar, priority and escalation administration |
| 30 | P1 | User profile | Department checks for Service access|Complete employee profile, reporting line and workload setup |
| 31 | P0 | Currencies | Existing currency screen only|Prove new currency POST, persistence, FX and base changes |
| 32 | P1 | Tenant creation | Existing tenant creation only|Complete separate company and business line provisioning and isolation |
| 33 | P0 | Company and territory setup | Editable geographic rules, parent and user assignment|Verify real addresses, hierarchy cycles, conflicting assignments and reassignment |
| 34 | P0 | Invitations and user management | Super-admin Service invitations with explicit acceptance and revocation|Complete employee onboarding, departments and hierarchy beyond Desk |

## Deployment and access validation

Apply the Auth migration for ServiceAgentGrant. In CRM Auth only, set NEXUS_DESK_WORKSPACES to a JSON array using this example structure. Replace the placeholders with immutable identifiers. The HTTPS origin must have no trailing slash.

```json
[{"tenantId":"crm1","deskTenantId":"desk1","departmentId":"service1","seats":1,"url":"https://desk.example.test","agents":[{"userId":"employee1","deskUserId":"staff1"}]}]
```

Use a dedicated random DESK_AGENT_ACCESS_TOKEN of at least 32 characters shared only by the two Auth services. Follow the Desk PR 9 instructions in docs/crm-bridge.md. Explicitly enroll the linked Desk tenant in DESK_AGENT_TENANT_IDS and apply the overlay across all staff services. An omitted tenant keeps standalone behavior. Verify the deployed configuration before enabling access. Revoke grants before removing identity mappings.

Super admin invites a verified Service employee from user settings. The employee accepts in CRM and signs in to Desk separately. Do not grant access by email matching alone. Test denial before acceptance, with wrong department or email, and with the authority unavailable. Test direct requests, refresh, websocket, revocation, return to Service, reinvitation and replay of old sessions. Keep customer intake and standalone tenants separate.

## Evidence boundaries

The fresh PostgreSQL tests use synthetic identities and injected claims. CRM Auth tested eight personas, one remaining seat, grant replacement, bad tokens, tenant and email mismatch, withdrawal and department change. Planning checked an individual quota and permissions with a simulated CRM response. Desk passed 86 focused tests. The installed pilot passed 20 English browser checks covering login or expected denial, reload and locale across eight CRM roles, ten Desk personas including a denied customer and two buyer fixtures. This predates installation of these changes. Require paired-build role journeys and retained evidence before sign-off. No live customer or financial operations were authorized by this review.
