# Nexus CRM — Domain Brains Specification (v2.0)

**Version:** 2.0  
**Date:** 16 December 2026  
**Scope:** Canonical `@nexus/domain-core` architecture, Use-Case contracts, the **12 Deterministic Business Engines**, and the **13th Brain (Private-AI Governance & Autonomy Engine)**.  
**Companion Documents:** [Blueprint v2.0](../nexus-crm-blueprint.md) | [System Architecture v2.0](./SYSTEM_ARCHITECTURE_V2.md) | [Nervous System v2.0](./NERVOUS_SYSTEM_V2.md)

---

## 1. The Iron Laws of the Nexus Brain

1. **Routes are dumb controllers.** A Fastify route may only: authenticate → authorize (`requirePermission` + route-authz hook) → parse Zod DTO → build `ExecutionContext` → invoke **one** `BusinessUseCase` → serialize `DomainResult<T>`. Routes never calculate money, mutate multiple tables directly, or publish events directly.
2. **All financial and compliance arithmetic uses `Decimal.js` (zero JS floats).** Rounding happens at the target currency's precision (`SAR: 2`, `AED: 2`, `EGP: 2`, `KWD/BHD/OMR: 3`, `USD: 2`) only at line/document boundaries, never mid-calculation.
3. **Every mutating use case is atomic and evented.** Inside a single tenant-scoped Prisma transaction (`runInTenantScope`), a use case validates → runs deterministic engines → persists domain state → appends immutable `AuditEntry` → writes canonical `OutboxMessage`(s).
4. **No monolith use-case files.** Break up `finance-service/src/use-cases/commercial-records.use-case.ts` (currently 3,373 LOC) into focused, single-action use cases (`CreateRfqUseCase`, `PriceQuoteUseCase`, `SubmitDiscountRequestUseCase`, `ApproveQuoteViaWhatsAppUseCase`, `ConvertQuoteToOrderUseCase`, `IssueInvoiceUseCase`, etc.), each ≤300 LOC and independently unit-testable.
5. **Agents never bypass the brains.** In Wave 3, AI agents call the exact same `BusinessUseCase` contracts as human users—with the caller's RBAC/RLS context and explicit autonomy caps. **The LLM never computes a price, tax, margin, credit exposure, or forecast number.**

---

## 2. Canonical `@nexus/domain-core` Contract

Every bounded context adopts the expanded `@nexus/domain-core` primitives:

```ts
export interface ExecutionContext {
  tenantId: string;
  actorId: string;
  actorType: 'USER' | 'API_KEY' | 'SYSTEM_WORKER' | 'AGENT' | 'PUBLIC_TOKEN';
  roles: string[];
  permissions: Set<string>;
  legalEntityId?: string;          // Active subsidiary for commercial operations
  environmentId: string;           // 'production' | sandbox environment UUID
  correlationId: string;
  idempotencyKey?: string;
  agentSessionId?: string;         // Populated when invoked by services/agents
  governanceMode: 'FAIL_CLOSED' | 'ADVISORY';
}

export type DomainResult<T> =
  | { ok: true; value: T; events: DomainEvent[]; warnings?: DomainWarning[] }
  | { ok: false; error: DomainError };

export interface BusinessUseCase<TInput, TOutput> {
  readonly name: string;           // e.g. 'revenue.quote.convert_to_order'
  readonly requiredPermission: string;
  execute(ctx: ExecutionContext, input: TInput): Promise<DomainResult<TOutput>>;
}
```

### Canonical Request-to-Brain Flow

```mermaid
flowchart LR
  Caller["Web UI / Public REST / WhatsApp / Agent"] --> Route["Fastify Route (Auth + RBAC + Zod DTO)"]
  Route --> UC["BusinessUseCase (Single Action)"]
  UC --> V["Validation & Blueprint Guards"]
  UC --> D["Deterministic Engines (Pricing / Credit / Tax / Settlement / Rollup)"]
  UC --> TX["Tenant-Scoped Prisma $transaction"]
  TX --> DB[("Context DB (RLS Enforced)")]
  TX --> Outbox["OutboxMessage + AuditLog"]
  Outbox --> Nervous["Kafka / Projections / Workflows / ERP / Notifications"]
```

---

## 3. The 12 Deterministic Business Engines

### Engine 1 — Validation & Field-Governance Engine (`platform`)
- **Purpose:** Evaluates tenant-defined validation rules, required fields, field-level security (FLS), and record locks prior to commit.
- **Invariants:**
  - Rejections return the exact tenant-authored validation message and field pointer (never generic HTTP 400).
  - FLS omits unreadable fields from API payloads on reads and strips unauthorized fields on writes across **both standard and custom modules** (closing the current 4-module limit).
  - Record sharing defaults strictly to **`PRIVATE` (fail-closed)** for all standard and custom modules.

### Engine 2 — Legal Coding & Gap-Free Auto-Numbering Engine (`platform` + `revenue`)
- **Purpose:** Generates tenant- and `LegalEntity`-scoped sequential document identifiers (`QT-2026-000412`, `INV-KSA-0001089`, `CN-EGY-000042`).
- **Invariants:**
  - Uses row-level `SELECT ... FOR UPDATE` inside the committing transaction so statutory e-invoice sequences (**ZATCA ICV** and **Egypt ETA internalId**) are **strictly monotonic and gap-free** per `LegalEntity` + document type + fiscal year.

### Engine 3 — Formula, Rollup Summary & Metadata Promotion Engine (`platform`)
- **Purpose:** Evaluates synchronous formula fields on save, maintains declarative **Rollup Summary Fields**, and governs Sandbox → Production metadata promotions.
- **New v2.0 Business Logic:**
  - **Rollup Summary Fields (`RollupFieldDefinition`):** Declarative parent aggregates (`SUM`, `COUNT`, `MIN`, `MAX`, `AVG`) with filter predicates—e.g., `Account.totalOpenPipeline`, `Account.ytdInvoicedAmount`, `Account.overdueArBalance`, `Deal.daysSinceLastBuyerReply`—updated atomically on same-context writes and asynchronously via idempotent consumers across contexts.
  - **Layout-Breakage Guard on Metadata Promotion:** Before `promotion.service.ts` promotes a field deletion, type change, or picklist removal from Sandbox to Production, it inspects every `PageLayout`, `ValidationRule`, `FormulaField`, `RollupField`, and active `Workflow` referencing that key. If any dependency would break, promotion **refuses and names the exact layout/rule**.
  - **Full Promotable Registry:** Expands promotion from 4 types to `customModule`, `customField`, `rollupField`, `validationRule`, `pageLayout`, `layoutRule`, `relatedList`, `globalPicklist`, and `labelTranslation`.
  - **Setup Audit Trail (`SetupAuditEntry`):** Every metadata, role, sharing, margin, credit, or legal-entity configuration mutation writes an immutable, diffed entry answering *"what changed in my org, by whom, and when?"*

### Engine 4 — CPQ Pricing & Tenant Margin Guardrail Engine (`revenue`)
- **Purpose:** Computes deterministic quote/order totals through the 10-rule pricing waterfall (`pricing-engine.ts`) with full profit protection.
- **Upgraded v2.0 Business Logic:**
  - **Replaces global `process.env.MIN_MARGIN_PCT`** with DB-backed **`MarginRule`** records scoped by `(tenantId, legalEntityId?, priceBookId?, productCategoryId?, productId?)` with specificity precedence: `Product > Category > PriceBook > LegalEntity > Tenant Default`.
  - Computes per-line and quote-level `costTotal`, `marginTotal`, and `marginPercent` in `Decimal.js` using preferred `VendorProduct.costPrice` or `Product.cost`.
  - **Live Margin Simulation API (`POST /api/v1/revenue/quotes/simulate`):** Lets reps test discounts and immediately see margin impact, required approval tier, and credit-limit check *before* saving.
  - **Hard Approval Binding:** Any quote violating a discount threshold OR falling below its `MarginRule.minMarginPct` sets `requiresApproval = true` and **cannot transition to `SENT` or `APPROVED`** until an `approval-service` decision records approver, approved margin/discount, and reason.

### Engine 5 — Customer Credit Limit & AR Aging Hold Engine (`revenue`)
- **Purpose:** Closes the gap where `Account.creditLimit` is stored in CRM but never enforced on sales/invoicing.
- **Domain Model Additions:**
  - `AccountCreditProfile` (in `revenue`, synced from `customer` + ERP): `creditLimit`, `creditCurrency`, `maxOverdueDays`, `creditStatus` (`ACTIVE | WATCH | HOLD | BLOCKED`), `erpSyncedAt`, `externalOpenArBalance`.
  - `CreditHoldRecord`: `entityType` (`QUOTE | ORDER | INVOICE`), `entityId`, `requestedAmount`, `openArBalance`, `pendingOrdersBalance`, `overdueAmount`, `maxOverdueDaysObserved`, `breachReasons[]`, `status` (`OPEN | APPROVED_OVERRIDE | REJECTED | RELEASED`), `approvalRequestId`.
- **Deterministic Evaluation Formula:**
  ```text
  projectedExposure = openArBalance + pendingUninvoicedOrders + currentDocumentTotal (all normalized to creditCurrency via locked FX rate)
  creditBreach      = creditLimit != null && projectedExposure > creditLimit
  agingBreach       = maxOverdueDays != null && oldestOpenInvoiceAgeDays > maxOverdueDays
  ```
- **Enforcement:**
  - On `ConvertQuoteToOrderUseCase` and `IssueInvoiceUseCase`: if `creditStatus === 'BLOCKED'`, hard reject (`422 CREDIT_BLOCKED`). If `creditBreach || agingBreach`, create a `CreditHoldRecord`, block order release, and automatically dispatch a Finance Credit-Hold `ApprovalRequest`.

### Engine 6 — B2B Settlement, Milestones, PDC, WHT & Co-Terming Engine (`revenue`)
- **Purpose:** Models how real B2B mid-market deals in KSA, UAE, Egypt, and global configured-product companies actually bill and collect cash.
- **Sub-Capabilities:**
  1. **Payment Milestones & Installments (`PaymentSchedule` + `PaymentMilestone`):** Quotes and Sales Orders define percentage or fixed-amount milestones (e.g., `30% ON_ACCEPTANCE`, `40% ON_DELIVERY`, `30% NET_30_ACCEPTANCE`). Sum of percentages must equal `100.00%` (Decimal assertion). Each milestone triggers a linked invoice with exact remaining-balance reconciliation.
  2. **Withholding Tax (`WithholdingTaxRule` & `Invoice.withholdingAmount`):** Configurable WHT rates by `LegalEntity`, vendor/customer tax classification, and service/goods category (e.g., Egypt 1%/3%/5%, KSA 5%/15%). Separates `grossTotal`, `vatAmount`, `withholdingAmount`, and `netPayableAmount` so AR reconciliation matches bank deposits to the cent when a buyer withholds tax at source.
  3. **Wire-Transfer Proof & Post-Dated Cheque (`PdcInstrument`) Ledger:**
     - Buyers or reps upload wire-transfer receipts (`PaymentProof`) entering `PENDING_FINANCE_VERIFICATION` before flipping an invoice to `PAID`.
     - Post-Dated Cheques track `chequeNumber`, `bankName`, `drawerName`, `issueDate`, `maturityDate`, `amount`, and state machine (`RECEIVED → DEPOSITED → CLEARED | BOUNCED | REPLACED`). A `BOUNCED` cheque automatically re-opens the invoice AR balance, triggers a `CreditHold`, and notifies Finance + Account Owner.
  4. **Subscription Amendments, Co-Terming & Auto-Uplift Renewals:**
     - Mid-term additions/upgrades compute exact day-count proration (`remainingDays / billingPeriodDays`, Decimal.js) and co-term new line items to the master `Contract.endDate`.
     - Scheduled renewal worker generates draft renewal quotes `Contract.renewalNoticeDays` before expiry, applying `Contract.annualUpliftPct` deterministically.

### Engine 7 — Multi-Entity & Pluggable `TaxComplianceAdapter` Engine (`revenue`)
- **Purpose:** Replaces single-tenant env vars and broken `zatca.ts` logic with a legally compliant, multi-subsidiary regional e-invoicing engine.
- **`LegalEntity` Model (`revenue`):**
  - `id`, `tenantId`, `code`, `legalName`, `commercialRegNo` (CR), `taxRegistrationNo` (VAT/TRN), `countryCode` (`SA | EG | AE | ...`), `baseCurrency`, `addressJson`, `bankIban`, `bankSwift`, `complianceDriver` (`ZATCA_SA_V2 | ETA_EG_V1 | FTA_AE_PEPPOL | NONE`), `encryptedCredentials` (AES-256-GCM per-entity CSID/keys/e-Token config), `icvCounter`, `lastInvoiceHash` (PIH).
- **Pluggable `TaxComplianceAdapter` Interface:**
  ```ts
  export interface TaxComplianceAdapter {
    readonly driver: 'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL' | 'NONE';
    validateEntityConfig(entity: LegalEntity): ValidationIssue[];
    validateInvoice(invoice: CanonicalInvoice, entity: LegalEntity): ValidationIssue[];
    submitStandardB2B(invoice: CanonicalInvoice, entity: LegalEntity): Promise<ClearanceResult>;
    submitSimplifiedB2C(invoice: CanonicalInvoice, entity: LegalEntity): Promise<ReportingResult>;
    submitCreditOrDebitNote(note: CanonicalNote, originalInvoice: CanonicalInvoice, entity: LegalEntity): Promise<ClearanceResult>;
  }
  ```
- **Mandatory Driver Fixes & Implementations:**
  - **`ZATCA_SA_V2` (Fixes all 4 live bugs in `zatca.ts`):**
    1. Build full UBL 2.1 XML including `UBLExtensions`, `ICV` (gap-free per `LegalEntity`), `PIH` (SHA-256 of previous cleared invoice), and **identical `UUID`** in both XML and Fatoora API payload.
    2. Canonicalize UBL XML (C14N11) before SHA-256 hashing (never hash JSON).
    3. Sign with per-entity ECDSA secp256k1 private key (XAdES-BES) and onboard CSID/Production CSID per `LegalEntity`.
    4. Encode TLV QR by concatenating **raw binary buffers** for **all 9 Phase 2 tags** (Seller, TRN, Timestamp, Total, VAT, XML Hash, ECDSA Signature, Public Key, CSID Stamp) and **base64-encoding once at the end**.
  - **`ETA_EG_V1` (Egypt Tax Authority):** Canonical Egypt ETA JSON v1.0 document builder, GS1/EGS item code validation, WHT/T4 tax subtype mapping, CAdES-BES signature via HSM/e-Token bridge service, and submission/status polling against ETA portal APIs.
  - **`FTA_AE_PEPPOL` (UAE e-Invoicing):** Peppol BIS 3.0 / PINT AE XML generator and Accredited Service Provider (ASP) adapter interface.

### Engine 8 — Blueprint State-Machine & Deal Velocity Engine (`automation` + `revenue`)
- **Purpose:** Enforces mandatory process gates on stage transitions and surfaces objective deal health.
- **Invariants:**
  - Blueprint validation remains a **hard precondition** for moving deals into `WON`/`LOST` (and any non-cached stage move).
  - **Deal Velocity & Stale-Deal Hygiene:** Computes rolling median stage duration per pipeline/tenant; flags open deals exceeding `2×` stage median OR lacking buyer activity beyond `Stage.maxIdleDays`, emitting `deal.at_risk` / `deal.rotten` events directly into workflows, notifications, and forecast risk bands.

### Engine 9 — Quorum Approval Engine (`automation`)
- **Purpose:** Unified multi-step approval engine (`ALL | ANY | N_OF_M` quorum, escalation timers, delegation, idempotent resume) wired cleanly to **four triggers**:
  1. CPQ Discount & Margin Floor breaches (`revenue`),
  2. Customer Credit Limit & AR Aging Holds (`revenue`),
  3. Sandbox → Production Metadata Promotions (`platform`),
  4. High-risk AI Agent write proposals (`agents`, Wave 3).

### Engine 10 — Workflow Automation Engine (`automation`)
- **Purpose:** 18+ node DAG executor with cycle cap (100), pause/resume, fork/join, safe expression sandbox, versioning & rollback, and idempotent `(workflowId, eventId)` execution claims.
- **v2.0 Additions:** Native action nodes for `credit_check`, `whatsapp_template_send`, `erp_sync_trigger`, `milestone_invoice_issue`, and explicit step-skip observability (every skipped or failed step records its human-readable reason; failures never masquerade as skips).

### Engine 11 — Assignment, Territory & Per-Tenant Entitlement Engine (`automation` + `identity`)
- **Purpose:** Deterministic territory/round-robin routing plus **Per-Tenant Usage & Entitlement Metering**.
- **Entitlement Metering (`identity`):**
  - Replaces the unused 2-call-site `entitlement.ts` with a cached, fail-closed `EntitlementGuard` enforcing the blueprint's **per-tenant + usage** pricing model across:
    - Active custom modules, Rollup fields, Sandbox environments, Legal Entities,
    - Monthly workflow executions, WhatsApp business conversations, e-invoice clearances, and AI agent runs.

### Engine 12 — Deduplication & E.164 Phone Canonicalization Engine (`customer`)
- **Purpose:** Keeps CRM master data clean and guarantees exact WhatsApp-to-Contact/Lead matching.
- **v2.0 Logic:**
  - **E.164 Phone Canonicalizer:** Normalizes all stored & inbound phone numbers using `libphonenumber-js` with tenant default country fallback (e.g., `+20 010...` / `010...` → `+2010...`, `+966 05...` / `05...` → `+9665...`), storing both `phoneRaw` and indexed `phoneE164`.
  - **Deterministic + Fuzzy Deduplication:** Exact match on `(emailNormalized | phoneE164 | taxRegistrationNo | domain)` + fuzzy name scoring, with configurable survivorship rules and reversible merge snapshots.
  - **Wave 4 Extension Hook:** Exposes a pluggable `TextNormalizer` pipeline so Arabic Alef/Ta-Marbuta/Yeh/Tashkeel normalization drops in cleanly during Wave 4 with zero schema redesign.

---

## 4. The 13th Brain — Private-AI Governance & Autonomy Engine (`agents`, Wave 3)

Built **strictly after Waves 1–2** so every tool maps 1-to-1 onto a consolidated, RLS-protected `BusinessUseCase`.

### Architecture & Guardrails
1. **Model Gateway (`LlmProviderConfig`):**
   - Defaults to **self-hosted VPC OpenAI-compatible inference** (vLLM / Ollama / TGI inside customer's VPC).
   - **Hard `VPC_ONLY_AI` Tenant Policy:** When enabled, `agents` refuses any non-RFC1918 / non-allowlisted model endpoint at both application config and container network-egress policy layers.
   - **PII Redaction Proxy:** When a tenant explicitly opts into a cloud LLM (Gemini / Claude / OpenAI), a deterministic middleware tokenizes emails, E.164 phone numbers, TRNs, IBANs, and customer names (`[CONTACT_1]`, `[TRN_1]`) before egress and re-hydrates them on return.
2. **Per-Tenant Autonomy Matrix (`AgentPolicy`):**
   Every tool is assigned one of four policies per tenant and role:
   - `DISABLED` — agent cannot invoke tool.
   - `SUGGEST_ONLY` — agent produces recommendation; no draft created.
   - `DRAFT_AND_APPROVE` — agent creates a staged proposal (`AgentApprovalTask`) requiring a human click (default for all external messages, quotes, merges, and metadata diffs).
   - `AUTO_WITHIN_CAPS` — agent executes autonomously inside strict deterministic bounds (e.g., auto-log activity from call/voice note; auto-draft quote with ≤0% extra discount; never auto-approve credit holds or discounts > tenant cap).
3. **Immutable `AgentActionLog` & 1-Click Undo:**
   - Every write captures `{ agentName, modelId, promptHash, citedRecordIds[], toolName, beforeSnapshot, afterSnapshot, approvalActorId?, reversible: boolean }`.
   - Any reversible mutation (field update, contact merge, follow-up draft, stage note) exposes a **1-click Undo** action that restores `beforeSnapshot` through the same use-case audit pipeline.
4. **Tool Grounding Rule:**
   - Pricing, tax, credit hold, margin, and forecast agents **cannot output free-text financial calculations**—they call `PriceQuoteUseCase`, `EvaluateCreditExposureUseCase`, or `GetForecastVarianceUseCase` and summarize the engine's exact signed response.
