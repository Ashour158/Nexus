# Contact consent review

Owner: tenant privacy administrator. Keep outbound providers disabled until the administrator has reviewed historical consent. Review only the current tenant using an authorized, tenant-scoped read-only session.

The earlier contact form could set the checkbox by default. A checkbox and timestamp alone are therefore insufficient. List and detail views project effective email permission from dated, sourced EMAIL or MARKETING grants, with explicit denials, expiry, and matching suppressed leads taking precedence. Legacy evidence is retained. Do not bulk approve unverified contacts. Record a new grant only after checking the source, scope and date with the customer. Never infer permission from an opportunity, deal or account.

This aggregate identifies historical checked contacts missing dated grant evidence. The count is a review queue, not an eligible audience. It does not subtract all suppressions.

```sql
SELECT count(*) AS needs_review
FROM "Contact" c
WHERE c."tenantId" = current_setting('app.current_tenant_id')
  AND c."deletedAt" IS NULL AND c."gdprConsent"
  AND NOT EXISTS (
    SELECT 1 FROM "ConsentRecord" r
    WHERE r."tenantId" = c."tenantId" AND r."contactId" = c.id
      AND r."channel" IN ('EMAIL','MARKETING') AND r."status" = 'GRANTED'
      AND r."grantedAt" IS NOT NULL AND btrim(r."source") <> ''
      AND r."withdrawnAt" IS NULL AND (r."expiresAt" IS NULL OR r."expiresAt" > now())
  );
```

Retest using synthetic addresses and providers disabled. Check an unknown contact, a confirmed address, an expired grant, an opt-out on a matching lead, and an opt-out after enrollment. The last two must remain blocked through final dispatch. Bulk verification performs CRM calls per recipient in groups of four. If validation is unavailable, resolve the availability issue and retry in smaller batches.
