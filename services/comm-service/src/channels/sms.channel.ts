import { createHttpClient } from '@nexus/service-utils';

export interface SmsEnvelope {
  to: string;
  body: string;
}

export interface SmsChannel {
  send(envelope: SmsEnvelope): Promise<void>;
}

function twilioBasicAuth(): string | null {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!sid || !token) return null;
  return Buffer.from(`${sid}:${token}`).toString('base64');
}

export function createSmsChannel(log: {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}): SmsChannel {
  const auth = twilioBasicAuth();
  const from = process.env.TWILIO_FROM?.trim();

  if (!auth || !from) {
    log.warn('SMS delivery unavailable. Twilio is not configured.');
    return {
      async send() {
        throw new Error('SMS transport is not configured.');
      },
    };
  }

  const sid = process.env.TWILIO_ACCOUNT_SID!.trim();

  const client = createHttpClient({
    baseURL: `https://api.twilio.com/2010-04-01/Accounts/${sid}`,
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    timeoutMs: 10_000,
    // The provider may already have accepted a timed-out POST. Reconcile before replay.
    maxRetries: 0,
    circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30_000 },
  });

  return {
    async send(envelope) {
      const body = new URLSearchParams({
        To: envelope.to,
        From: from,
        Body: envelope.body,
      });
      await client.post('/Messages.json', body.toString());
    },
  };
}
