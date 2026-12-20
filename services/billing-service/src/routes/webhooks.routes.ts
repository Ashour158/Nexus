import { recordStripeSettlement } from '../lib/stripe-receipt.js';
import { cancelSubscription } from '../lib/subscription.poller.js';
import { externalProvidersEnabled } from '../lib/external-providers.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import Stripe from 'stripe';
import type { NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import type { BillingPrisma } from '../prisma.js';
import {
  findInvoiceByStripeId,
  findSubscriptionByStripeId,
  type PinClient,
} from '../lib/pinned-lookup.js';

export async function registerWebhooksRoutes(
  app: FastifyInstance,
  prisma: BillingPrisma,
  _producer: NexusProducer,
  pinClient: PinClient
): Promise<void> {
  await app.register(
    async (r) => {
      // Verify the exact signed bytes. A parsed object cannot preserve whitespace.
      r.removeContentTypeParser('application/json');
      r.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
      // ─── STRIPE WEBHOOK ──────────────────────────────────────────────────
      // No auth guard — validated via Stripe-Signature header instead
      for (const path of ['/api/v1/webhooks/stripe', '/api/v1/billing/webhooks/stripe']) {
        r.post(
          path,
          {
            config: { rawBody: true },
          },
          async (request: FastifyRequest, reply: FastifyReply) => {
            if (!externalProvidersEnabled()) return reply.code(503).send({ success: false, error: 'Stripe is disabled' });
            const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
            const stripeKey = process.env.STRIPE_SECRET_KEY;

            if (!webhookSecret || !stripeKey) {
              app.log.error('STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET not configured');
              return reply.code(500).send({ success: false, error: 'Stripe not configured' });
            }

            const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });

            const sig = request.headers['stripe-signature'] as string | undefined;
            if (!sig) {
              return reply.code(400).send({ success: false, error: 'Missing Stripe-Signature header' });
            }

            let event: Stripe.Event;
            try {
              // Use raw body for signature verification
              if (!Buffer.isBuffer(request.body)) throw new Error('Missing signed payload');
              const rawBody = request.body;
              event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
            } catch (err) {
              const message = err instanceof Error ? err.message : 'Webhook signature verification failed';
              app.log.warn({ err }, 'Stripe webhook signature verification failed');
              return reply.code(400).send({ success: false, error: message });
            }

            try {
              switch (event.type) {
                case 'invoice.payment_succeeded': {
                  const stripeInvoice = event.data.object as Stripe.Invoice;
                  if (stripeInvoice.id) {
                    // No tenant on this request: the pin names the row, the row names the
                    // tenant, and the write runs inside it.
                    const invoice = await findInvoiceByStripeId(pinClient, stripeInvoice.id);
                    if (!invoice) throw new Error('Provider invoice has not been linked');
                    await runInTenantScope({ tenantId: invoice.tenantId }, () =>
                      recordStripeSettlement(prisma, invoice.tenantId, invoice.id, stripeInvoice, new Date()));
                  }
                  break;
                }

                case 'invoice.payment_failed': {
                  const stripeInvoice = event.data.object as Stripe.Invoice;
                  if (stripeInvoice.id) {
                    const invoice = await findInvoiceByStripeId(pinClient, stripeInvoice.id);
                    if (invoice && invoice.status === 'OPEN') {
                      await runInTenantScope({ tenantId: invoice.tenantId }, () =>
                        prisma.invoice.updateMany({
                          where: { id: invoice.id, tenantId: invoice.tenantId, status: 'OPEN' },
                          data: { status: 'PAST_DUE' },
                        })
                      );
                    }
                  }
                  break;
                }

                case 'customer.subscription.deleted': {
                  const stripeSub = event.data.object as Stripe.Subscription;
                  if (stripeSub.id) {
                    const sub = await findSubscriptionByStripeId(pinClient, stripeSub.id);
                    if (!sub) throw new Error('Provider subscription has not been linked');
                    await runInTenantScope({ tenantId: sub.tenantId }, () =>
                      cancelSubscription(prisma, sub.tenantId, sub.id, 'provider', new Date()));
                  }
                  break;
                }

                default:
                  app.log.info({ type: event.type }, 'Unhandled Stripe event type');
              }
            } catch (err) {
              app.log.error({ err, eventType: event.type }, 'Error processing Stripe webhook event');
              return reply.code(503).send({ received: false, error: 'Provider event requires reconciliation' });
            }

            return reply.send({ received: true });
          }
        );
      }
    }
  );
}
