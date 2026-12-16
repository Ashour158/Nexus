import { callInternalService, NexusError } from '@nexus/service-utils';
import { z } from 'zod';

const id = z.string().min(1).max(256);
const phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
const digest = z.string().regex(/^[a-f\d]{64}$/);
const snapshot = z.object({
  quoteId: id, quoteNumber: id, accountId: id, contactId: id, recipientPhone: phone,
  quoteHash: digest, currency: z.string().length(3), total: z.string(),
});
const approval = z.object({
  senderE164: phone, messageId: id, quoteHash: digest, approvedAt: z.string().datetime({ offset: true }),
  otpVerified: z.boolean(), provider: z.enum(['MOYASAR', 'TAP']).optional(), legalEntityId: id.optional(),
});
const issued = z.object({ orderId: id, invoiceId: id, invoiceNumber: id });
const cleared = issued.extend({ clearanceId: id, status: z.literal('CLEARED') });
const checkout = cleared.extend({ paymentUrl: z.string().url().startsWith('https://') });

function endpoint(tenantId: string, quoteId: string) {
  return {
    tenantId: id.parse(tenantId), service: 'finance-service',
    baseUrl: process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002',
    path: '/api/v1/internal/whatsapp/quotes/' + encodeURIComponent(id.parse(quoteId)),
  };
}

export async function snapshotCommerceQuote(tenantId: string, quoteId: string) {
  const response = await callInternalService<{ data: unknown }>(endpoint(tenantId, quoteId));
  const result = snapshot.parse(response.data);
  if (result.quoteId !== quoteId) throw new NexusError('QUOTE_MISMATCH', 'The quote identity changed.', 409);
  return result;
}

/** The trusted inbound handler supplies verified challenge evidence, never an OTP secret. */
export async function approveCommerceQuote(input: z.infer<typeof approval> & { tenantId: string; quoteId: string }) {
  const target = endpoint(input.tenantId, input.quoteId);
  const body = approval.parse(input);
  if (!body.otpVerified) throw new NexusError('OTP_REQUIRED', 'Verify the buyer before acceptance.', 403);
  async function step(name: 'approve' | 'clear' | 'link') {
    const result = await callInternalService<{ data: unknown }>({
      ...target, method: 'POST', path: target.path + '/' + name, body, timeoutMs: 60000,
    });
    return result.data;
  }
  // Replaying all three commands is safe: finance owns and journals each
  // side effect. Never send a link after a pending or simulated clearance.
  const invoice = issued.parse(await step('approve'));
  const receipt = cleared.parse(await step('clear'));
  if (receipt.invoiceId !== invoice.invoiceId || receipt.orderId !== invoice.orderId || receipt.invoiceNumber !== invoice.invoiceNumber) {
    throw new NexusError('CLEARANCE_MISMATCH', 'Clearance does not match the issued document.', 409);
  }
  const link = checkout.parse(await step('link'));
  if (link.invoiceId !== invoice.invoiceId || link.orderId !== invoice.orderId || link.invoiceNumber !== invoice.invoiceNumber ||
      link.clearanceId !== receipt.clearanceId) {
    throw new NexusError('CHECKOUT_MISMATCH', 'Payment link does not match the clearance.', 409);
  }
  return link;
}
