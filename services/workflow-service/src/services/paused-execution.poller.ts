import type { WorkflowPrisma } from '../prisma.js';
import { runInTenantScope } from '@nexus/service-utils';

type Logger = { warn: (obj: unknown, msg?: string) => void };

/**
 * Resume PAUSED executions whose resumeAt has passed.
 *
 * Which executions are due is a cross-tenant question. Read as the application role
 * with no tenant bound this returned 0 rows without raising, so nothing was ever
 * resumed and the poller reported success every thirty seconds. The candidate read is
 * the sweeper's (SELECT only); each resume runs inside its own tenant, on the scoped
 * client, where a crossed write is a policy violation rather than a silent success.
 *
 * Split out of index.ts so it can be driven by a proof: a timer in a bootstrap file is
 * a timer nothing can call.
 */
export function startPausedExecutionPoller(
  sweep: WorkflowPrisma | null,
  executions: { runExecution: (id: string) => Promise<unknown> },
  log: Logger,
  intervalMs = 30_000
): () => void {
  const tick = async () => {
    if (!sweep) return;
    try {
      const due = await sweep.workflowExecution.findMany({
        where: { status: 'PAUSED', resumeAt: { lte: new Date() } },
        select: { id: true, tenantId: true },
        take: 50,
      });
      const CONCURRENCY = 5;
      for (let i = 0; i < due.length; i += CONCURRENCY) {
        const batch = due.slice(i, i + CONCURRENCY);
        await Promise.all(
          batch.map(({ id, tenantId }: { id: string; tenantId: string }) =>
            runInTenantScope({ tenantId }, () =>
              Promise.resolve(executions.runExecution(id)).catch((err) =>
                log.warn({ err, id }, 'execution resume failed')
              )
            )
          )
        );
      }
    } catch (err) {
      log.warn({ err }, 'Paused execution poll failed');
    }
  };

  const handle = setInterval(() => {
    void tick();
  }, intervalMs);
  if (typeof handle.unref === 'function') handle.unref();
  return () => clearInterval(handle);
}
