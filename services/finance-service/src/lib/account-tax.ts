import { BusinessRuleError, callInternalService } from '@nexus/service-utils';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import { taxCountry } from './tax-country.js';

type TaxDb = Pick<Prisma.TransactionClient, 'taxRate' | 'taxZone'>;
type TaxAccount = { taxZoneId?: string | null; country?: string | null };

// Quotes and renewals must use the same bill-to country and fractional tax rate.
export async function resolveAccountTax(
  db: TaxDb, tenantId: string, accountId: string, account: TaxAccount | null, customProvider = false
) {
  // Finance holds negotiated pricing overrides. The CRM is authoritative for
  // the bill-to country, including accounts not mirrored in finance.
  let country = account?.country;
  if (!customProvider && !account?.taxZoneId &&
      db.taxZone?.count && await db.taxZone.count({ where: { tenantId, isActive: true, country: { not: null } } })) {
    const result = await callInternalService<{ data?: { id: string; country?: string | null; billingCountry?: string | null } }>({
      service: 'crm-service', tenantId,
      baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
      path: '/api/v1/internal/accounts/' + encodeURIComponent(accountId), timeoutMs: 3000,
    });
    if (result.data?.id !== accountId) throw new BusinessRuleError('Verify the billing account before calculating tax.');
    country = result.data.billingCountry?.trim() || result.data.country || country;
  }
  country = taxCountry(country);
  const rate = await resolveTaxRate(db, tenantId, { taxZoneId: account?.taxZoneId, country });
  return { country, rate, taxRate: rate?.fraction ?? null };
}

async function resolveTaxRate(db: TaxDb, tenantId: string, account: TaxAccount) {
  function describeRate(row: { id: string; rate: unknown }, from: 'tax-zone' | 'country') {
    return { fraction: Number(row.rate), percent: Number(row.rate) * 100, rowId: row.id, from };
  }
  if (!('taxRate' in db) || !db.taxRate) {
    return null;
  }

  // 1. Account's explicit tax zone.
  const zoneId = account?.taxZoneId ?? null;
  if (zoneId) {
    const zoneRate = await db.taxRate.findFirst({
      where: { tenantId, zoneId, isActive: true, zone: { isActive: true } },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
      select: { id: true, rate: true },
    });
    if (zoneRate) return describeRate(zoneRate, 'tax-zone');
  }

  // 2. Account's country → TaxZone.country join.
  const country = account.country;
  if (country && 'taxZone' in db && db.taxZone) {
    const zone = await db.taxZone.findFirst({
      where: { tenantId, country: { equals: country.trim(), mode: 'insensitive' }, isActive: true },
      select: {
        rates: {
          where: { tenantId, isActive: true },
          orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
          take: 1,
          select: { id: true, rate: true },
        },
      },
    });
    const rate = zone?.rates?.[0];
    if (rate?.rate != null) return describeRate(rate, 'country');
  }

  // Country-less legacy zones are not global. Only explicit assignments may use them.
  return null;
}
