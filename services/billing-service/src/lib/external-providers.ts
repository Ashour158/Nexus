export function externalProvidersEnabled() {
  const flag = process.env.NEXUS_EXTERNAL_PROVIDERS_ENABLED;
  return flag === 'true' && process.env.NEXUS_STRIPE_ENABLED === 'true' &&
    !!process.env.NEXUS_STRIPE_EVIDENCE_REF?.trim();
}
