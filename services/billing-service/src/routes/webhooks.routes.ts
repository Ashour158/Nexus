import { externalProvidersEnabled } from '../lib/external-providers.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import Stripe from 'stripe';
import { NexusProducer, TOPICS } from '@nexus/kafka';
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
  producer: NexusProducer,
  pinClient: PinClient
): Promise<void> {
  await app.register(
    async (r) => {
      // ─── STRIPE WEBHOOK ──────────────────────────────────────────────────
      // No auth guard — validated via Stripe-Signature header instead
      r.post(
        '/webhooks/stripe',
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
            const rawBody = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(request.body));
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
                  if (invoice && invoice.status !== 'PAID') {
                    await runInTenantScope({ tenantId: invoice.tenantId }, () =>
                      prisma.invoice.update({
                        where: { id: invoice.id },
                        data: { status: 'PAID', paidAt: new Date() },
                      })
                    );
                    try {
                      await producer.publish(TOPICS.PAYMENTS, {
                        type: 'payment.received',
                        tenantId: invoice.tenantId,
                        invoiceId: invoice.id,
                        // finance's AR document for this period, when it has issued
                        // one: it is what lets finance attach the money to the
                        // document it issued rather than parking it as unapplied.
                        financeInvoiceId: invoice.financeInvoiceId ?? undefined,
                        amount: stripeInvoice.amount_paid / 100,
                        currency: (stripeInvoice.currency ?? 'usd').toUpperCase(),
                        stripeInvoiceId: stripeInvoice.id,
                      });
                    } catch (kafkaErr) {
                      app.log.warn({ kafkaErr }, 'Failed to publish payment.received from Stripe webhook');
                    }
                  }
                }
                break;
              }

              case 'invoice.payment_failed': {
                const stripeInvoice = event.data.object as Stripe.Invoice;
                if (stripeInvoice.id) {
                  const invoice = await findInvoiceByStripeId(pinClient, stripeInvoice.id);
                  if (invoice && invoice.status === 'OPEN') {
                    await runInTenantScope({ tenantId: invoice.tenantId }, () =>
                      prisma.invoice.update({
                        where: { id: invoice.id },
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
                  if (sub && sub.status !== 'CANCELLED') {
                    await runInTenantScope({ tenantId: sub.tenantId }, () =>
                      prisma.subscription.update({
                        where: { id: sub.id },
                        data: {
                          status: 'CANCELLED',
                          cancelledAt: new Date(),
                        },
                      })
                    );
                    try {
                      await producer.publish(TOPICS.PAYMENTS, {
                        type: 'subscription.cancelled',
                        tenantId: sub.tenantId,
                        subscriptionId: sub.id,
                      });
                    } catch (kafkaErr) {
                      app.log.warn({ kafkaErr }, 'Failed to publish subscription.cancelled from Stripe webhook');
                    }
                  }
                }
                break;
              }

              default:
                app.log.info({ type: event.type }, 'Unhandled Stripe event type');
            }
          } catch (err) {
            app.log.error({ err, eventType: event.type }, 'Error processing Stripe webhook event');
            // Return 200 to prevent Stripe retrying for processing errors
          }

          return reply.send({ received: true });
        }
      );
    },
    { prefix: '/api/v1/billing' }
  );
}
