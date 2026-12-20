import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createFieldCrypto, deriveAes256Key } from './crypto.js';

describe('deriveAes256Key', () => {
  it('accepts a 32-byte UTF-8 secret', () => {
    const raw = '12345678901234567890123456789012';
    const key = deriveAes256Key(raw);
    expect(key.length).toBe(32);
    expect(key.toString('utf8')).toBe(raw);
  });

  it('accepts a 64-character hex-encoded 32-byte secret', () => {
    const expected = crypto.randomBytes(32);
    const key = deriveAes256Key(expected.toString('hex'));
    expect(key.length).toBe(32);
    expect(key.equals(expected)).toBe(true);
  });

  it('accepts a base64-encoded 32-byte secret (openssl rand -base64 32)', () => {
    const expected = crypto.randomBytes(32);
    const b64 = expected.toString('base64');
    expect(b64.length).toBe(44);
    const key = deriveAes256Key(b64);
    expect(key.length).toBe(32);
    expect(key.equals(expected)).toBe(true);
  });

  it('rejects short or malformed secrets', () => {
    expect(() => deriveAes256Key('')).toThrow(/INTEGRATION_SECRET_KEY/);
    expect(() => deriveAes256Key('too-short')).toThrow(/INTEGRATION_SECRET_KEY/);
    expect(() => deriveAes256Key('not-valid-base64-and-not-32-bytes-long!!')).toThrow(
      /INTEGRATION_SECRET_KEY/
    );
  });

  it('round-trips encryption/decryption with a base64 master key', () => {
    const b64Key = crypto.randomBytes(32).toString('base64');
    const fc = createFieldCrypto(b64Key);
    const ciphertext = fc.encrypt('sk_live_secret_token');
    expect(ciphertext).not.toContain('sk_live_secret_token');
    expect(fc.decrypt(ciphertext)).toBe('sk_live_secret_token');
  });
});
