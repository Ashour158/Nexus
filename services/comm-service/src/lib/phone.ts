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
