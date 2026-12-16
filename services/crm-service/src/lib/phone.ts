import { computeBlindIndex } from '@nexus/security';
import parsePhoneNumber, { isSupportedCountry, type CountryCode } from 'libphonenumber-js/max';

function supported(country?: string | null): CountryCode | undefined {
  const value = typeof country === 'string' ? country.trim().toUpperCase() : '';
  if (!value) return undefined;
  const aliases: Record<string, string> = {
    EGYPT: 'EG', EGY: 'EG', KSA: 'SA', 'SAUDI ARABIA': 'SA', SAU: 'SA', UAE: 'AE', 'UNITED ARAB EMIRATES': 'AE',
  };
  const code = aliases[value] ?? value;
  return isSupportedCountry(code) ? code as CountryCode : undefined;
}

// Configure regional defaults per workspace in both CRM and Comm. Never try
// multiple regions for a single local number: that could link the wrong person.
export function phoneCountry(tenantId: string, country?: string | null): string {
  const explicit = supported(country);
  if (explicit) return explicit;
  const config = process.env.PHONE_COUNTRY_BY_TENANT;
  if (config) {
    const regions = JSON.parse(config) as Record<string, string>;
    if (Object.hasOwn(regions, tenantId)) return supported(regions[tenantId]) ?? '';
  }
  return supported(process.env.PHONE_DEFAULT_COUNTRY ?? 'EG') ?? '';
}

export function normalizePhone(raw: string, country = process.env.PHONE_DEFAULT_COUNTRY ?? 'EG'): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 128) return null;
  const value = raw.trim().replace(/^00/, '+');
  const phone = parsePhoneNumber(value, { defaultCountry: supported(country), extract: false });
  return phone?.isValid() && !phone.ext ? phone.number : null;
}

export type PhoneFields = { phone?: string | null; mobile?: string | null; country?: string | null };

export const phoneHash = (tenantId: string, e164: string) => computeBlindIndex('phone:' + tenantId + ':' + e164);

export function canonicalFields(tenantId: string, source: PhoneFields, contact: boolean) {
  const region = phoneCountry(tenantId, source.country);
  const phoneRaw = source.phone ?? null;
  const phoneE164 = normalizePhone(phoneRaw ?? '', region);
  const mobileE164 = contact ? normalizePhone(source.mobile ?? '', region) : null;
  return {
    phoneRaw, phoneE164, phoneHash: phoneE164 && phoneHash(tenantId, phoneE164),
    ...(contact ? { mobileE164, mobileHash: mobileE164 && phoneHash(tenantId, mobileE164) } : {}),
  };
}

// Derive only from the permission-filtered write, using unchanged values from
// the loaded row to recompute both identities when its country changes.
export function indexPhonePatch(
  tenantId: string, current: PhoneFields, patch: Record<string, unknown>, contact: boolean
) {
  const changedCountry = 'country' in patch;
  if (!changedCountry && !('phone' in patch) && !(contact && 'mobile' in patch)) return;
  const { mobileE164, mobileHash, ...phone } = canonicalFields(tenantId, { ...current, ...patch }, contact);
  if (changedCountry || 'phone' in patch) Object.assign(patch, phone);
  if (contact && (changedCountry || 'mobile' in patch)) Object.assign(patch, { mobileE164, mobileHash });
}
