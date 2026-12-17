# Frontend Design Reference - Nexus CRM

> Historical review. Findings, scores and design directions refer to an earlier build. Use the current acceptance tracker for release decisions.

> Source: Ahmed's Stitch-created InsightStream CRM reports concept. This file turns that visual direction into the target UI/UX blueprint for Nexus CRM.

---

## 1. Design Goal

Nexus CRM should feel like a premium enterprise operating workspace: fast, dense, calm, readable, and trustworthy. It should prioritize daily selling, inspection, approvals, reporting, configuration, and customer lifecycle work over marketing-style presentation.

The design reference is the two-panel Reports screen: blue primary actions, white cards, slate text, compact charts, status badges, executive tables, clean spacing, and data-dense layouts that remain easy to scan.

---

## 2. Visual System

| Token | Direction |
|---|---|
| Primary color | Blue / indigo around `#4F6CF7`; use as action, selected nav, chart accent |
| Background | App shell light neutral, content bands white or very light slate |
| Text | Slate/dark body text, clear hierarchy, no low-contrast gray for important data |
| Cards | Radius 8px or less, thin border, subtle shadow only where hierarchy needs it |
| Data density | Compact tables, 40-48px rows, sticky headers, no oversized marketing sections |
| Typography | Inter or equivalent, stable font sizes, no viewport-scaled type |
| Charts | Simple bar, donut, line, sparkline, funnel, territory bars; always labeled |
| Badges | Semantic colors: success green, active blue, warning amber, danger red, neutral slate |
| Icons | Use lucide icons for nav, table actions, workflow nodes, filters, exports, uploads |
| RTL | Full Arabic/RTL support for layout, nav, tables, charts, dates, currency |

---

## 3. App Shell

| Area | Requirement |
|---|---|
| Sidebar | Grouped navigation, collapsible, icon + label, support pinned favorites |
| Topbar | Global search, create button, notifications, approvals, user/tenant switcher |
| Breadcrumbs | Present on detail/admin pages, not on dashboard home |
| Command palette | Open records, create actions, jump to modules, run saved views |
| Workspace tabs | Optional recent/open record tabs for power users |
| Quick create | Lead, contact, account, opportunity, task, quote, note |
| Global filters | Date range, team, owner, territory where applicable |
| Realtime | Notification badge, event feed, background refresh, stale-data markers |

### Navigation Groups

| Group | Modules |
|---|---|
| Home | Dashboard, My Tasks, Approvals, Calendar |
| Sales | Leads, Accounts, Contacts, Opportunities, Activities |
| Revenue | Products, Price Books, Quotes, Orders, Contracts, Commissions |
| Customer | Customer Success, Renewals, Surveys, Buyer Rooms |
| Intelligence-Free Operations | Rules, Workflows, Data Quality, Imports, Exports |
| Reporting | Dashboards, Reports, Forecast, Audit Reports |
| Integrations | Email, Calendar, Maps, Telephony, ERP, E-signature, Webhooks |
| Admin | Users, Roles, Fields, Layouts, Pipelines, Templates, Security, Compliance |

---

## 4. Core Screen Blueprints

### 4.1 Executive Dashboard

| Component | Requirement |
|---|---|
| KPI strip | Revenue, pipeline, win rate, sales cycle, quote turnaround, health risk |
| Revenue performance | Target vs actual, period switcher, drilldown to records |
| Pipeline velocity | Donut or funnel with stage counts and aging |
| Forecast summary | Commit, best case, pipeline, manager override status |
| Alerts | Approval overdue, stale deals, data quality issues, sync failures |
| Recent events | Event feed linked to audit and record timeline |

### 4.2 Reports Page

Replicate and extend the Stitch concept.

| Component | Details |
|---|---|
| Period switcher | Monthly, quarterly, yearly, custom range |
| Revenue Performance card | Large metric, target vs actual legend, bar chart by period |
| Pipeline Velocity card | Donut chart with stage counts and active deal total |
| KPI strip | Win rate, average deal value, sales cycle, customer LTV, quote turnaround |
| Top Strategic Wins table | Client, executive lead, amount, region, vertical, impact score |
| Detailed Performance Log | Date, customer, owner, value, status, actions, pagination |
| Territory panel | Horizontal bars by territory with trend deltas |
| Recent Events panel | Actor, action, timestamp, link to audit log |
| Report builder | Field picker, filters, grouping, chart type, schedule, export |

### 4.3 Record Detail Pages

Every major entity should share a predictable layout.

| Region | Contents |
|---|---|
| Header | Record name, status, owner, primary actions, more menu |
| Summary band | Key fields, health/status, last activity, next action |
| Left/main panel | Timeline, details, related records, notes, stage/path |
| Right panel | Tasks, approvals, documents, collaborators, data quality |
| Tabs | Overview, Activity, Related, Documents, History, Audit |
| Inline editing | Permission-aware editable fields with validation and save state |
| Attachments | Drag/drop upload, preview, version, classify, link to template |

### 4.4 Leads

| View | Requirement |
|---|---|
| Lead queue | Owner/queue filters, SLA timer, score band, source, next action |
| Lead detail | Qualification checklist, activity timeline, routing reason, duplicate panel |
| Conversion wizard | Account/contact/opportunity mapping, dedupe review, required-field validation |
| Nurture view | Sequence enrollment, fatigue controls, stop reasons |

### 4.5 Accounts and Contacts

| View | Requirement |
|---|---|
| Account 360 | Revenue, open pipeline, activities, contracts, contacts, health, documents |
| Hierarchy view | Tree layout, parent/child rollups, drag-safe relationship editing |
| Org chart | Contacts, roles, influence, buying committee |
| Contact detail | Consent, communication preferences, relationship map, timeline |
| Data quality panel | Duplicate candidates, missing fields, stale fields, merge review |

### 4.6 Opportunities

| View | Requirement |
|---|---|
| Pipeline board | Kanban with stage aging, amount, owner, close date, warnings |
| Deal detail | Methodology checklist, stakeholders, competitors, close plan, documents |
| Forecast panel | Category, probability, manager override, history, rollup effect |
| Mutual action plan | Buyer-facing milestones, owners, dates, status |
| Deal room | Secure buyer portal with documents, quote status, tasks, approvals |

### 4.7 CPQ and Quotes

| View | Requirement |
|---|---|
| Quote builder | Products, bundles, quantity, discounts, margin, tax, terms |
| Guided configuration | Required options, incompatible options, validation messages |
| Template picker | Brand, language, region, quote type, legal terms |
| Approval panel | Required approvers, status, comments, SLA, audit trail |
| Preview | PDF preview, buyer link, email send, e-signature status |
| Version comparison | Draft vs sent vs accepted, changed fields and lines |

### 4.8 Customer Success

| View | Requirement |
|---|---|
| CS dashboard | Health bands, onboarding progress, renewal pipeline, risk queue |
| Success plan | Milestones, stakeholders, objectives, risks, tasks |
| Renewal workspace | Contract, quote, history, expansion opportunities, approval status |
| Survey results | NPS/CSAT trends, comments, linked account/contact |

### 4.9 Low-Code Admin Studio

| Builder | UX Requirement |
|---|---|
| Field builder | Type picker, validation, permission, preview, publish workflow |
| Layout builder | Drag sections, role variants, mobile preview, rollback |
| Pipeline builder | Stages, required fields, probability, stage gates |
| Workflow builder | Canvas nodes: trigger, condition, wait, task, approval, notification, webhook |
| Approval builder | Matrix editor with threshold, role, escalation, SLA |
| Template builder | Quote/contract/email templates, variables, sample render |
| Report builder | Dataset, joins, filters, charts, schedule, export |
| Publish flow | Draft, test, review, schedule, activate, rollback |

### 4.10 Documents and Archive

| Feature | UX Requirement |
|---|---|
| Entity attachments | Documents panel on leads, accounts, contacts, opportunities, quotes, orders, contracts |
| Upload | Drag/drop, classify, assign version, optional description |
| Preview | Secure preview modal with metadata and version list |
| Generated docs | Quote PDFs, contract PDFs, evidence packages |
| Archive | Archive badge, restore action, legal-hold indicator |
| Audit | Document viewed, downloaded, replaced, deleted, restored |

### 4.11 Integrations

| Connector | UX Requirement |
|---|---|
| Email | Connect mailbox, sync status, matched/unmatched messages, consent warnings |
| Calendar | Meeting sync, attendee matching, outcome logging |
| Maps | Account map, territory map, route planning, nearby accounts |
| Telephony | Call logs, recordings link, outcome, follow-up task |
| ERP | Customer/order/finance sync status, mapping, reconciliation |
| E-signature | Envelope status, signer list, callback log |
| Webhooks | Endpoint config, secret rotation, retry history, replay |

---

## 5. Data Table Standard

| Element | Requirement |
|---|---|
| Columns | Chooser, resize, reorder, sticky important columns |
| Filters | Saved views, advanced filter builder, quick filters, owner/team/date |
| Sorting | Multi-column sort where useful |
| Bulk actions | Permission-aware, preview impact, confirm destructive actions |
| Row actions | View, edit, assign, archive, export, more menu |
| Status badges | Consistent colors and labels across modules |
| Empty state | Actionable create/import/connect message |
| Loading | Skeleton rows, stable dimensions |
| Error | Inline retry, correlation ID, support copy |
| Pagination | Page size, cursor support, total where efficient |
| Export | Permission check, reason capture, audit |

---

## 6. Service Data Mapping

| UI Surface | Primary Data Source | Supporting Sources |
|---|---|---|
| Dashboard KPIs | Reporting service | Opportunity, quote, order, CS projections |
| Pipeline board | Opportunity service | Account, contact, activity, workflow |
| Account 360 | Account service | Contact, opportunity, contract, CS, document |
| Quote builder | Quote service | Product, pricing, workflow, document |
| Reports | Reporting service | Domain projections, audit, integration status |
| Recent events | Realtime/event projection | Audit, domain event stream |
| Admin studio | Metadata service | Auth, workflow, validation |
| Workflow builder | Workflow service | Metadata, notification, integration |
| Document panel | Document service | Storage, audit, entity permissions |
| Integration hub | Integration service | Audit, data, domain sync state |
| Security center | Auth service | Audit, tenant, compliance |

---

## 7. Interaction Rules

1. Do not show raw JSON to users on production screens.
2. Every chart must support drilldown to underlying records where permissions allow.
3. Every mutation must show validation errors beside the field and summary errors at form level.
4. Every long-running job must show progress, result, row-level errors where applicable, and retry/rollback actions.
5. Every approval must show requester, reason, threshold, approver, SLA, comments, and audit history.
6. Every external sync status must show last success, last failure, next retry, and replay option.
7. Every archive/delete action must show retention/legal-hold implications.
8. Every low-code publish action must support preview/test and rollback.
9. Every page must work in English and Arabic/RTL.
10. Every core workflow must be usable on laptop and tablet; field-sales essentials must work on mobile.

---

## 8. Implementation Priority

1. Reports page and dashboard visual system
2. App shell, grouped sidebar, topbar, global search, command palette
3. Record detail standard with timeline, documents, audit, and related records
4. Leads, accounts, contacts, opportunities with clean tables and saved views
5. Quote builder and quote template UX
6. Admin low-code studio foundations
7. Integration hub and sync health pages
8. Compliance/security center
9. Mobile and RTL polish across all core screens
