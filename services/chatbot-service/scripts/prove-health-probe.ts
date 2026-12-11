/**
 * Proof: the readiness probe answers 200 on the unscoped client and 503 on the
 * bound one, so the two clients are not interchangeable and the probe must use
 * the right one.
 *
 * Why this exists. A container health probe arrives with no JWT, so there is no
 * tenant in scope. On a tenant-bound client `SELECT 1` refuses, `checkDatabase`
 * reports not-ok, and `registerHealthRoutes` answers 503: the container looks
 * crashed while it is perfectly healthy, and an orchestrator restarts it in a
 * loop. The defect is invisible to any test that seeds a tenant first, which is
 * every test that touches a route.
 *
 * What it needs: the service's database URL (any database; the probe is SELECT 1)
 * and the generated Prisma client for the service.
 *
 * What it does NOT prove: the HTTP surface. This calls `checkDatabase` and maps
 * its result to the status code `registerHealthRoutes` would send; it does not
 * start the service, because `index.ts` awaits a Kafka producer and there is no
 * broker here.
 */
import { checkDatabase } from '@nexus/service-utils';
import { getPrisma, getScopedPrisma } from '../src/prisma.js';

async function statusOf(client: Parameters<typeof checkDatabase>[0]): Promise<{ status: number; ok: boolean; message?: string }> {
  const result = await checkDatabase(client);
  return { status: result.ok ? 200 : 503, ok: result.ok, message: result.message };
}

async function main(): Promise<void> {
  const unscoped = await statusOf(getPrisma() as never);
  const bound = await statusOf(getScopedPrisma() as never);

  console.log(`unscoped client: ${unscoped.status} ${unscoped.ok ? 'ok' : `not ok (${String(unscoped.message).slice(0, 90)})`}`);
  console.log(`bound client   : ${bound.status} ${bound.ok ? 'ok' : `not ok (${String(bound.message).slice(0, 90)})`}`);

  const ok = unscoped.status === 200 && bound.status === 503;
  console.log(
    ok
      ? '\nok   the probe is 200 on the unscoped client and 503 on the bound one'
      : '\nFAIL expected 200 on the unscoped client and 503 on the bound one'
  );
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('proof harness error:', err);
  process.exit(1);
});
