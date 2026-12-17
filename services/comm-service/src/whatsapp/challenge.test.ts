import { expect, it, vi } from 'vitest';
import { deliverChallenge } from './inbound.js';

it('reclaims a failed code, ignores duplicate callbacks and rotates the code only once on RESEND', async () => {
  const key = { tenantId: 't', recipient: '+10000000000', phoneNumberId: '42' };
  const approval = { status: 'OFFERED', otpHash: null, attempts: 2 };
  const receipts = new Map<string, Record<string, unknown>>();
  const store = {
    whatsAppQuoteApproval: {
      findFirst: () => ({ ...approval }),
      updateMany: ({ where, data }: any) => {
        if (where.id !== 'approval') return { count: 0 };
        Object.assign(approval, data);
        return { count: 1 };
      },
    },
    whatsAppMessage: {
      findFirst: ({ where }: any) => receipts.get(where.id),
      create: ({ data }: any) => receipts.set(data.id, data),
      updateMany: ({ where, data }: any) => Object.assign(receipts.get(where.id)!, data),
    },
  };
  const db = { ...store, $transaction: (run: (tx: typeof store) => unknown) => run(store) };
  const sendMessage = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue({ messageId: 'sent' });
  const send = (id: string, resend = false) => deliverChallenge(db as never, key, { sendMessage } as never,
    'approval', 'test-secret', id, resend, new Date());
  await expect(send('original')).rejects.toThrow('offline');
  expect([...receipts.values()][0]?.status).toBe('FAILED');
  await send('original');
  await send('original');
  const first = approval.otpHash;
  await send('replacement', true);
  await send('new-request', true);
  expect(approval.otpHash).not.toEqual(first);
  expect(approval.attempts).toBe(2);
  expect(sendMessage).toHaveBeenCalledTimes(3);
  expect([...receipts.values()].map(row => row.status)).toEqual(['SENT', 'SENT']);
  expect([...receipts.values()].every(row => !/\d{6}/.test(String(row.body)))).toBe(true);
});
