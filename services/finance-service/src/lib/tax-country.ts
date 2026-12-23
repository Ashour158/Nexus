// Existing CRM accounts store English territory names from Intl.DisplayNames.
// Build the reverse lookup once and never guess a code from a name prefix.
const region = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const codes = new Map<string, string>();
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
for (const first of letters) {
  for (const second of letters) {
    const code = first + second;
    const name = region.of(code);
    if (name && new Intl.Locale('en-' + code).region === code) codes.set(name.toLowerCase(), code);
  }
}
export function taxCountry(value: string | null | undefined) {
  const input = value?.trim();
  if (!input) return null;
  return codes.get(input.toLowerCase()) ?? input.toUpperCase();
}
