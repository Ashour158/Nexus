import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

export function deriveAes256Key(rawKey: string): Buffer {
  const utf8 = Buffer.from(rawKey, 'utf8');
  if (utf8.length === 32) return utf8;

  if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    const hex = Buffer.from(rawKey, 'hex');
    if (hex.length === 32) return hex;
  }

  // Matches `openssl rand -base64 32` used by scripts/prod/secrets-init.sh for ENCRYPTION_MASTER_KEY.
  if (/^[A-Za-z0-9+/]{42,44}={0,2}$/.test(rawKey)) {
    const b64 = Buffer.from(rawKey, 'base64');
    if (b64.length === 32) return b64;
  }

  throw new Error(
    'INTEGRATION_SECRET_KEY must be 32 UTF-8 bytes, 64 hex characters, or 32-byte base64.'
  );
}

export function createFieldCrypto(keyInput: string) {
  const key = deriveAes256Key(keyInput);
  return {
    encrypt(plain: string): string {
      const iv = randomBytes(IV_LEN);
      const cipher = createCipheriv(ALGO, key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]).toString('base64url');
    },
    decrypt(blob: string): string {
      const buf = Buffer.from(blob, 'base64url');
      const iv = buf.subarray(0, IV_LEN);
      const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
      const data = buf.subarray(IV_LEN + TAG_LEN);
      const decipher = createDecipheriv(ALGO, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    },
  };
}

export function signWebhookBody(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}
