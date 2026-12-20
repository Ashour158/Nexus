export function externalProvidersEnabled() {
  const flag = process.env.NEXUS_EXTERNAL_PROVIDERS_ENABLED;
  return flag === 'true';
}
