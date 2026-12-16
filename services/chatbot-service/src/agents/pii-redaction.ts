/**
 * Deterministic PII Redaction Proxy (v2.0 Day 6).
 *
 * Strips sensitive personal & financial identifiers (emails, E.164 / MENA phone
 * numbers, IBANs, VAT/TRN IDs, credit card PANs) BEFORE any prompt leaves the
 * VPC, replacing them with reversible opaque tokens (`[PII_EMAIL_1]`, etc.).
 */

export type PiiRedactionResult = {
  redactedText: string;
  tokenMap: Record<string, string>;
  redactedCount: number;
};

type PiiRule = {
  label: string;
  pattern: RegExp;
};

const PII_RULES: PiiRule[] = [
  // IBAN (SA, AE, EG, EU — 15 to 34 alphanumeric chars starting with 2-letter country + 2 check digits)
  { label: 'IBAN', pattern: /\b(?:SA|AE|EG|KW|BH|QA|OM|JO|GB|DE|FR)[0-9]{2}[A-Z0-9]{11,30}\b/gi },
  // Email addresses
  { label: 'EMAIL', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  // Credit card PANs (13–19 digits with optional spaces or hyphens)
  { label: 'CARD', pattern: /\b(?:\d[ -]*?){13,19}\b/g },
  // International / MENA E.164 phone numbers (+966..., +20..., +971..., +1...)
  { label: 'PHONE', pattern: /\+[1-9]\d{7,14}\b/g },
  // Saudi/UAE 15-digit VAT TRN (explicitly prefixed or standalone 3...3)
  { label: 'TRN', pattern: /\b3\d{13}3\b/g },
];

export function redactPii(input: string): PiiRedactionResult {
  if (!input) {
    return { redactedText: input, tokenMap: {}, redactedCount: 0 };
  }

  let redactedText = input;
  const tokenMap: Record<string, string> = {};
  const valueToToken = new Map<string, string>();
  const counters: Record<string, number> = {};
  let redactedCount = 0;

  for (const rule of PII_RULES) {
    redactedText = redactedText.replace(rule.pattern, (match) => {
      // Avoid double-redacting tokens already inserted by earlier rules.
      if (match.startsWith('[PII_')) return match;
      // For CARD rule, ignore short/non-card digit runs that are actually 15-digit Saudi TRNs starting & ending with 3.
      if (rule.label === 'CARD') {
        const digitsOnly = match.replace(/[^\d]/g, '');
        if (digitsOnly.length === 15 && digitsOnly.startsWith('3') && digitsOnly.endsWith('3')) {
          return match;
        }
        if (digitsOnly.length < 13 || digitsOnly.length > 19) return match;
      }

      const existing = valueToToken.get(match);
      if (existing) {
        redactedCount += 1;
        return existing;
      }

      const nextIdx = (counters[rule.label] ?? 0) + 1;
      counters[rule.label] = nextIdx;
      const token = `[PII_${rule.label}_${nextIdx}]`;
      tokenMap[token] = match;
      valueToToken.set(match, token);
      redactedCount += 1;
      return token;
    });
  }

  return { redactedText, tokenMap, redactedCount };
}

export function restorePii(text: string, tokenMap: Record<string, string>): string {
  if (!text || Object.keys(tokenMap).length === 0) return text;
  let restored = text;
  for (const [token, original] of Object.entries(tokenMap)) {
    restored = restored.split(token).join(original);
  }
  return restored;
}
