export function externalProvidersEnabled() {
  return process.env.NEXUS_EXTERNAL_PROVIDERS_ENABLED === 'true';
}

// Keep independent deployment controls. The reference identifies the reviewed
// certification or sandbox record, never the credential itself.
export function providerEnabled(provider: string) {
  return externalProvidersEnabled() && ['TAP', 'MOYASAR', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL'].includes(provider) &&
    process.env['NEXUS_' + provider + '_ENABLED'] === 'true' &&
    !!process.env['NEXUS_' + provider + '_EVIDENCE_REF']?.trim();
}

export function jurisdictionEnabled(driver: string, country: string) {
  const allowed: Record<string, string> = { SA: 'ZATCA_SA_V2', EG: 'ETA_EG_V1', AE: 'FTA_AE_PEPPOL' };
  return allowed[country] === driver && providerEnabled(driver);
}
