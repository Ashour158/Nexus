export function externalProvidersEnabled() {
  const flag = process.env.NEXUS_EXTERNAL_PROVIDERS_ENABLED;
  return process.env.NODE_ENV === 'production' ? flag === 'true' : flag !== 'false';
}
