import { z } from 'zod';
import { usageMetrics, type UsageCommand, type UsageDecision } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';

const rule = z.object({ limit: z.number().int().min(0).max(2_000_000_000), mode: z.enum(['hard', 'soft']) });
export const planInput = z.object({
  plan: z.string().trim().min(1).max(128), enabled: z.boolean(),
  limits: z.partialRecord(z.enum(usageMetrics), rule),
});
export const commandInput = z.object({
  metric: z.enum(usageMetrics), key: z.string().regex(/^[a-f0-9]{64}$/),
  operation: z.enum(['reserve', 'release']),
});
type Plan = z.infer<typeof planInput>;
// Optional operator-owned signup template. Without one, billing provisions
// entitlements explicitly and metered actions stay closed until that happens.
// Match the six enforced meters in scripts/prod/metering-preflight.sh.
// The library also reserves two names that have no live reservation path.
export const signupMetrics = usageMetrics.filter(metric => metric !== 'rollup_fields' && metric !== 'legal_entities');
export function signupPlan(raw = process.env.NEXUS_SIGNUP_PLAN_JSON): Plan | null {
  if (!raw?.trim()) return null;
  const value = planInput.parse(JSON.parse(raw));
  if (!value.enabled || signupMetrics.some(metric => !value.limits[metric])) {
    throw new Error('Signup plan must be enabled and specify all usage metrics');
  }
  return value;
}
const slots = new Set(['custom_modules', 'legal_entities', 'rollup_fields', 'sandboxes']);
const deny: UsageDecision = { allowed: false, warning: false, used: 0, limit: 0, replay: false };

export function usageService(prisma: AuthPrisma) {
  const plans = new Map<string, { expires: number; value: Plan }>();
  async function load(tenantId: string) {
    const hit = plans.get(tenantId);
    if (hit && hit.expires > Date.now()) return hit.value;
    const row = await prisma.tenantEntitlement.findFirst({ where: { tenantId } });
    if (!row) return null;
    const value = planInput.parse(row);
    if (plans.size >= 5000) plans.clear();
    plans.set(tenantId, { value, expires: Date.now() + 15000 });
    return value;
  }
  return {
    async provision(tenantId: string, input: Plan) {
      const data = planInput.parse(input);
      await prisma.tenantEntitlement.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
      plans.delete(tenantId);
    },
    async summary(tenantId: string) {
      const month = new Date().toISOString().slice(0, 7);
      const counters = await prisma.usageCounter.findMany({ where: { tenantId, period: { in: ['active', month] } } });
      return { plan: await load(tenantId), counters };
    },
    async apply(tenantId: string, command: UsageCommand, now = new Date()): Promise<UsageDecision> {
      const { metric, key: keyHash, operation } = commandInput.parse(command);
      const plan = await load(tenantId);
      const policy = plan?.limits[metric];
      if (operation !== 'release' && (!plan?.enabled || !policy)) {
        const unavailable = { ...deny, reason: !plan ? 'missing_plan' : !plan.enabled ? 'disabled_plan' : 'missing_metric' };
        return unavailable;
      }
      const { limit, mode } = policy ?? { limit: 0, mode: 'hard' };
      const period = slots.has(metric) ? 'active' : now.toISOString().slice(0, 7);
      const identity = { tenantId, metric, period };
      const claim = { tenantId, metric, keyHash };
      return prisma.$transaction(async tx => {
        // Upsert and lock the counter before inspecting claims. A duplicate delivery
        // sees the committed first receipt, even if it took the last available unit.
        await tx.usageCounter.createMany({ data: [identity], skipDuplicates: true });
        const where = { tenantId_metric_period: identity };
        const { used } = await tx.usageCounter.update({ where, data: { used: { increment: 0 } } });
        const prior = await tx.usageClaim.findFirst({ where: claim });
        if (operation === 'release') {
          if (!prior || prior.period !== period) return { allowed: true, warning: false, used, limit, replay: true };
          await tx.usageClaim.deleteMany({ where: { ...claim, period } });
          await tx.usageCounter.update({ where, data: { used: { decrement: 1 } } });
          return { allowed: true, used: used - 1, limit, replay: false, warning: false };
        }
        if (prior && (!prior.expiresAt || prior.expiresAt > now)) {
          return { allowed: true, used, limit, warning: used > limit, replay: true };
        }
        if (used >= limit && mode === 'hard') return { ...deny, used, limit };
        const expiresAt = metric === 'whatsapp_conversations' ? new Date(now.getTime() + 86400000) : null;
        await tx.usageClaim.upsert({
          where: { tenantId_metric_keyHash: claim },
          create: { ...claim, period, expiresAt }, update: { period, expiresAt, createdAt: now },
        });
        await tx.usageCounter.update({ where, data: { used: { increment: 1 } } });
        return { allowed: true, used: used + 1, limit, warning: used >= limit, replay: false };
      });
    },
  };
}
