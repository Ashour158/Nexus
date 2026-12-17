# NEXUS CRM — UI/UX Redesign Brief

> Historical review. Findings, scores and design directions refer to an earlier build. Use the current acceptance tracker for release decisions.
*A complete description of the system, every page, and the UX rules — written to hand to a design tool (Stitch) or a designer. Goal: a better-looking, more coherent UI that **surfaces every backend capability** while **preserving the UX patterns that already work.***

---

## 0. How to use this document
- Sections 1–4 set the frame (product, personas, the global shell, the UX rules to keep and the ones to fix).
- Section 5 is the full information architecture (the nav).
- Section 6 defines the **6 reusable page archetypes** — design these once and 90% of the app inherits them.
- Section 7 lists **every page** (143 of them) mapped to an archetype, with what each must surface.
- Sections 8–10 cover theming/responsive/a11y, the component inventory, and the **visual-direction choices you pick from**.
- **Nothing here dictates the "look."** Colors, type, density, and mood are the open decision — see §10.

---

## 1. Product overview, personas, goals

**Nexus** is a full enterprise CRM+CPQ+RevOps suite (34 microservices) competing with Salesforce / HubSpot / Zoho / Dynamics. It runs the whole revenue lifecycle: **Lead → Qualify → Deal → Quote/CPQ → Order → Invoice → Renewal → Support**, plus marketing, analytics, automation, low-code, and admin.

**Personas (design for all five):**
1. **Sales rep** — lives in Deals, Leads, Pipeline, Activities, Inbox. Wants speed: log a call, move a deal, send a quote in seconds. Mobile-frequent.
2. **Sales manager / RevOps** — Forecast, Analytics, Dashboards, Territories, Approvals, Reports. Wants accuracy + drill-down.
3. **Finance / deal-desk** — Quotes, RFQs, Orders, Invoices, Contracts, Tax, Commissions. Wants control + audit.
4. **Support agent** — Tickets, Knowledge, Portal, Chatbot. Wants queue + SLA clarity.
5. **Admin** — the Admin panel, Settings, Users/Roles, Custom Fields, Workflows, Integrations. Wants power + safety.

**Design goals (in priority order):**
1. **Surface everything** — every module below has real backend depth; today ~40% of it is buried or under-exposed. The redesign must expose merge/dedup, timelines, field-history, audit, saved views, bulk actions, exports, custom fields, and automation on the objects that have them.
2. **One coherent system** — a single design language across all 143 pages (today it drifts).
3. **Speed & low click-depth** — the rep's top 5 actions reachable in ≤2 clicks or via ⌘K.
4. **Trustworthy data** — clear empty/loading/error states; never fabricate; show "as of" timestamps on metrics.
5. **Enterprise polish** — dense but calm; accessible (WCAG 2.1 AA); full light **and** dark theme; responsive to mobile.

---

## 2. The global shell (persistent chrome — spec every element)

Every authenticated page sits inside this shell. Redesign these first; they set the tone.

**A. Left sidebar (primary nav)** — 10 collapsible groups (see §5). Behaviors to keep: active-item highlight, group auto-expands to the active route, collapsible to icon-rail, mobile = slide-over drawer. Fix: dedupe entries, remove legacy items, segment-aware active state.

**B. Top bar** — contains, left→right: breadcrumbs (fix: title-case all segments, not just 12) · **global search** (typeahead across deals/contacts/accounts/leads/activities/quotes/KB, permission-scoped) · **⌘K command palette** (jump-to + quick actions — keep, expand) · **create (+)** quick-add menu · **notifications bell** (unread count, dropdown, mark-read/dismiss) · **help** (fix: currently dead — wire to a help drawer / KB) · **locale switcher** (en/ar, RTL-aware) · **theme toggle** (fix: rebuild properly, see §8) · **user menu** (profile, settings, logout).

**C. Right context rail (new, optional)** — for detail pages: activity/timeline, AI insights, "who's following," related records. Reusable slot.

**D. Toasts** — bottom-right, success/error/info. Keep the shared system.

**E. Confirm dialogs** — a single shared modal for destructive actions (keep — this is already best-in-class in the codebase; do not regress to `window.confirm`).

---

## 3. Interaction patterns to PRESERVE (these already work — keep them across the redesign)
- **Command palette (⌘K)** and **global search** — mature; keep and make more prominent.
- **Saved Views** — per-list saved filter/column sets (deals, quotes, tickets, invoices, activities…). Expose everywhere a list exists.
- **Column visibility** + **filters** + **bulk-action bar** (select rows → update/delete/tag/reassign/export).
- **Inline edit** (editable cells for status/priority/owner) — expand to more list columns.
- **Unified timeline / activity feed** on records — the 360 view. Extend to money objects (quotes/invoices/orders).
- **Skeleton loaders** (87 files today), **actionable empty states** (with a primary CTA), **retry-on-error** states.
- **Follow / subscribe** on records + a **feed** page.
- **Onboarding wizard** (5 steps) — keep, refine visually.

---

## 4. Known UX problems to FIX in the redesign
1. **Dark mode is broken** — only ~17% themed and it auto-activates on OS-dark, producing a broken mixed UI. (We've disabled it for now.) Redesign must ship a **complete, token-based light + dark theme** (see §8).
2. **Dead "Help" button** — no help surface. Add a help drawer fed by the Knowledge Base.
3. **Breadcrumbs** show raw hyphens for uncovered routes ("Win-loss"). Title-case everything.
4. **Duplicate / legacy nav** — two Commissions, two Journeys, overlapping RFQ/Integrations entries. One canonical entry each.
5. **"Coming soon" stubs shipped in Settings** (session mgmt, login history, webhook mgmt, HR) and disabled connector tiles — either wire or hide; never ship dead affordances.
6. **module-registry status misrepresents reality** on `/system-map` (working modules labeled "preview/needs-backend"). Reconcile to truth.
7. **Scattered admin** — mostly consolidated into `/admin`, but ensure the redesign keeps a single grouped admin hub, each feature a full page.
8. **Inconsistent density/spacing/type** across pages — the redesign's whole point: one system.

---

## 5. Information architecture (the nav — 10 groups)

| Group | Modules |
|---|---|
| **Sales** | Dashboard · Leads · Deals · Pipeline · Quotes · Forecast |
| **Customer** | Contacts · Accounts · Activities · Calendar |
| **Product** | Products (+ price books, kits/bundles) |
| **Revenue** | Invoices · Contracts · Orders · Commissions · Incentives · RFQs |
| **Analytics** | Reports · Analytics · Dashboards · Report Builder · Win/Loss · Competitors · Leaderboard · Funnel |
| **Operations** | Approvals · Workflows · Automation Rules · Cadences · Territories · Journeys / Command Center |
| **Communications** | Inbox (email) · Messages (WhatsApp) · Notes · Feed · Notifications |
| **Support** | Tickets · Knowledge Base · Chatbot · Portal |
| **Settings** | 30 config pages (see §7.6) |
| **Admin** | Admin Panel (14 pages) · Org Chart · System Map · Recycle Bin |

---

## 6. The 6 reusable page archetypes (design these, inherit everywhere)

**Archetype A — List/Index view.** Toolbar (search, saved-views dropdown, filters, column toggle, **Export**, **Import**, **+ New**) → data table (sortable, inline-edit cells, row-select) → bulk-action bar on selection → pagination. Left optional filter rail. Empty/loading/error states. *Used by ~30 modules.*

**Archetype B — Record 360 / detail.** Header (name, key badges/status, owner, primary actions: Edit, Convert, Clone, Delete, Follow) → left: field panel (with **inline edit**, **custom fields**, **field-history** peek) → center: **tabbed workspace** (Overview · Activities/Timeline · Notes · Attachments · Related [contacts/deals/quotes/orders] · Emails · **Audit log**) → right rail: AI insights, followers, next-best-action. *Used by every object with a `[id]` page.*

**Archetype C — Board / Kanban.** Column-per-stage, drag-to-move (with stage-gating rules), card = compact record, quick-edit, WIP counts, weighted totals per column. *Used by Pipeline, and optionally Tickets, Journeys.*

**Archetype D — Builder / canvas.** Node/step canvas or form-builder with a live preview + palette + inspector. *Used by Workflow builder, Report builder, Journey/Command-Center, Automation-rule builder, Low-code module/layout builder, Quote builder, Cadence builder.*

**Archetype E — Dashboard / analytics.** KPI stat-tiles (with sparklines + "as of") → chart grid (bar/line/funnel/leaderboard) → drill-down. Date-range + filter controls. Honest empty/degraded states. *Used by Dashboard, Analytics, Dashboards, Forecast, Reports, Win/Loss, Funnel, Leaderboard, Admin Health.*

**Archetype F — Settings / admin form.** Section nav (left) → grouped form or config table (right) with save/reset, validation, and permission gating. *Used by all 30 Settings + 14 Admin pages.*

---

## 7. Page-by-page (all 143) — grouped by IA, mapped to archetype, with "must surface"

> Convention: **[A]**–**[F]** = archetype. "Surface" = backend capability that must be visible in the UI (it exists but is under-exposed today).

### 7.1 Sales
- **/dashboard** **[E]** — rep/manager home: my open deals, tasks due, pipeline by stage, forecast vs quota, recent activity, AI at-risk deals. *Surface: AI insights, quota attainment, activity feed.*
- **/leads** **[A]** + **/leads/[id]** **[B]** + **/leads/new** — lead list with score, status, source; detail with **convert** (→ contact+account+deal), dedup, scoring breakdown, timeline. *Surface: lead-score explanation, dedup, convert flow (today a dead-end — make it a first-class action), field-history.*
- **/deals** **[A]** + **/deals/[id]** **[B]** + **/deals/[id]/edit** + **/deals/new** — deals with amount, stage, probability, close date; 360 with **product line-items, deal teams/splits, Deal Room, competitors, stakeholders/buying-committee, win/lose actions, clone, timeline, AI win-probability + next-best-action**. *Surface: line-items roll-up, teams/splits, deal-room, competitor tracking, AI panel.*
- **/pipeline** **[C]** + **/pipeline/analytics** **[E]** — kanban by stage, drag-to-move (stage-gated), weighted column totals. *Surface: stage-gate rules, weighted pipeline.*
- **/quotes** **[A]** + **/quotes/[id]** **[B]** + **/quotes/new** **[D]** — CPQ quotes; builder with template/account/contact/line-items, discount→approval gate, e-sign, PDF, versioning, archive. *Surface: CPQ pricing waterfall, approval status, e-sign status, view-tracking, versions.*
- **/forecast** **[E]** — weighted pipeline, categories (commit/best-case/pipeline), hierarchy roll-up, snapshots/trend, what-if, AI-weighted. *Surface: categories, hierarchy, what-if, quota attainment.*

### 7.2 Customer
- **/contacts** **[A]** + **/contacts/[id]** **[B]** + **/contacts/[id]/portal** + **/contacts/duplicates** — contacts with full history, **merge**, dedup, relationships/org-chart, consent/GDPR, enrichment, mail, custom fields. *Surface: merge, buying-committee relationships, consent records, enrichment, field-history, audit.*
- **/accounts** **[A]** + **/accounts/[id]** **[B]** + **/accounts/duplicates** — accounts with hierarchy roll-ups, health score, related contacts/deals/quotes/orders, **merge**, attachments. *Surface: hierarchy, health, 360 related tabs, data-quality score.*
- **/activities** **[A]** — calls/tasks/meetings/emails with type icons, outcomes, reminders, recurrence, overdue. *Surface: quick-log, recurrence, reminders.* (Fix: give Tasks/Meetings first-class CRUD — today read-only projections.)
- **/calendar** **[E/A]** — month/week calendar of activities/meetings; create event. *Surface: real calendar sync (today a no-op flag).*

### 7.3 Product
- **/products** **[A]** + **/products/[id]** **[B]** — catalog with price, currency, taxable; **kits/bundles, vendors, price books**. *Surface: price lists, UoM, bundles, stock signal (to build).*

### 7.4 Revenue
- **/invoices** **[A]** + **/invoices/[id]** **[B]** — invoices with lifecycle, tax, PDF, payment status.
- **/contracts** **[A]** — contracts with sign/terminate lifecycle. *(Fix: add void/delete.)*
- **/orders** **[A]** + **/orders/[id]** **[B]** — sales orders from quotes; fulfillment/delivery status. *(Fix: add edit/cancel + fulfillment %.)*
- **/commissions** **[A]** — commission statements per rep (currency-aware), plan rules.
- **/incentives** **[A]** — contests/gamification, leaderboards, contest metrics.
- **/rfqs** **[A]** + **/rfqs/[id]** **[B]** — RFQ lifecycle → Quote.

### 7.5 Analytics
- **/reports** **[E]** + **/reports/builder** **[D]** + **/reports/manager** + **/reports/performance** + **/reports/rep/[id]** — self-serve BI, scheduled reports, role visibility, drill-down, export.
- **/analytics** **[E]** + **/analytics/dashboards** + **/analytics/dashboards/[id]** + **/analytics/reports/builder** **[D]** + **/analytics/win-loss** + **/analytics/competitors** + **/analytics/leaderboard** + **/analytics/funnel** — flexible query engine, saved dashboards, win/loss, competitor analysis, funnel (cohort), leaderboard. *Surface: query builder, smart insights (trend/anomaly), forecast categories.*

### 7.6 Operations
- **/approvals** **[A/B]** — approval inbox, parallel/quorum (N-of-M), delegation, escalation, policy admin, detail drawer. *Surface: policy matrix, quorum, delegation chain.*
- **/workflows** **[A]** + **/workflows/[id]** **[D]** — workflow builder (nodes: approval, validation, SLA, cron triggers, branches).
- **Automation Rules** (**/admin/automation-rules**) **[A/D]** — cross-module "when X on any module → do Y"; conditions, actions, run history, meta catalog.
- **/cadences** **[A]** + **/cadences/[id]** **[D]** + enroll — sales sequences, A/B, exit-on-reply, step execution.
- **/territories** **[A]** — territory assignment rules, auto-routing, routing logs, test-assignment.
- **/journeys** + **/journeys/[id]** + **/journeys/new** + **/command-center** + **/command-center/[journeyId]** **[D]** — customer-journey orchestration.

### 7.7 Communications
- **/inbox** **[A/B]** — email threads, reply, compose, threading.
- **/messages/whatsapp** **[A/B]** — WhatsApp conversations (in/out), templates.
- **/notes** **[A]** — @mention notes, entity linking.
- **/feed** **[A]** — followed-record activity feed.
- **/notifications** **[A]** — in-app inbox, read/dismiss, preferences (per-channel).

### 7.8 Support
- **/tickets** **[A]** + **/tickets/[id]** **[B]** + **/tickets/sla-policies** **[F]** — cases with state-machine, SLA due/breach, comments (public/internal), assign, history.
- **/knowledge** **[A]** + **/knowledge/[id]** + **/knowledge/new** — KB article lifecycle + search indexing. *(Also feeds the Help drawer.)*
- **/chatbot** **[A/E]** — conversation state, intent routing, analytics.
- **/portal/settings** + **/contacts/[id]/portal** **[F]** — customer portal identity/branding, expose quotes/orders/invoices, online accept.

### 7.9 Settings (30 pages) **[F]**
Company · Users · Roles (RBAC matrix) · Profile · Currencies · Custom Fields (low-code) · Field Permissions · Validation Rules · Pipelines · Scoring Rules · Quote config · Quote Automation · Tax (+ ZATCA) · Data Privacy · GDPR · Data Quality · Duplicates · Modules (low-code) + Modules/[id] · Org Structure · SSO · AI Models · Notifications · Workflows · Migration · Integrations (+ Slack/Teams/Webhooks/ZATCA). *Group these into a clean sectioned Settings home; each opens a full page with max control depth.*

### 7.10 Admin (14 pages) **[F/E]** + utilities
`/admin` hub → API Keys · Audit log · Automation Rules · Feature Flags · **Health** (E, system status + charts) · Mail Accounts · Roles · Settings · Tenants (+[id]) · Users (+[id]) · Validation Rules. Plus **/org-chart**, **/system-map** (E, live service map — reconcile statuses), **/recycle-bin** (restore soft-deleted), **/status** (public-ish status).

---

## 8. Theming, responsive, accessibility (hard requirements)
- **Full light + dark**, token-based (CSS variables that flip on `.dark`). No hardcoded `bg-white`/hex. Dark mode must be complete before re-enabling the toggle. Do **not** auto-activate on OS preference until parity.
- **Responsive**: desktop (dense tables + rail), tablet (collapsible rail), mobile (drawer nav, cards instead of wide tables, bottom action bar for rep actions). The rep flows must be fully mobile-usable.
- **RTL + i18n**: Arabic is shipped (en/ar). Use logical properties (start/end), mirror layout in RTL.
- **A11y (WCAG 2.1 AA)**: keyboard nav everywhere, visible focus rings, `aria` roles on nav/dialogs/tables, `aria-live` on toasts/banners, focus-trap in modals + command palette, ≥4.5:1 contrast. (Enterprise procurement gate — non-negotiable.)
- **Numeric data**: tabular-nums; right-align money; currency-aware formatting; "as of <time>" on every metric.

---

## 9. Component inventory (the design system to define)
Buttons (primary/secondary/ghost/danger) · inputs/select/combobox/date/currency · data table (sort/select/inline-edit/sticky header/virtualized) · saved-views control · filter chips + filter panel · bulk-action bar · tabs · cards · stat-tile (+ sparkline) · charts (bar/line/area/funnel/leaderboard) · kanban board + card · timeline/activity feed · badges/status pills (semantic: won/lost/open, SLA ok/warn/breach) · avatars · confirm dialog · side drawer · toasts · empty/skeleton/error states · command palette · breadcrumb · pagination · stepper (onboarding/builders) · node canvas (builders) · form section + field + field-history popover · file dropzone · comment thread · notification item.

---

## 10. Visual direction — **your choice** (pick one to anchor the look)
The archetypes and IA above are the *structure*; the **look** is open. Four coherent directions to choose from (details/mockups on request):

1. **"Modern SaaS clean"** — white/neutral canvas, one confident accent, generous spacing, subtle shadows, rounded-md. Reads like Linear/Attio. Safe, fast to build, broad appeal.
2. **"Dense data cockpit"** — compact rows, hairline dividers, muted palette + semantic status colors, information-dense tables and tiles. Reads like Bloomberg/Salesforce Lightning-pro. Best for power users/RevOps.
3. **"Warm enterprise"** — softer neutrals with a warm bias, larger type, calm cards, friendly empty states. Reads like HubSpot/Notion. Approachable for mixed-skill teams.
4. **"Bold dark-first"** — dark canvas as the primary theme, vivid accent, glowing charts, high contrast. Distinctive; demo-striking. (Requires the full dark tokens first.)

*Each can be delivered in light+dark; the choice sets the default mood, density, palette bias, and type personality.*

---

### Deliverable note
This brief is the **structure + content spec**. Once you pick a visual direction (§10), that plus this document is what Stitch (or a designer) needs to produce the redesign — page by page, archetype by archetype — with every backend capability surfaced.
