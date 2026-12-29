import type { FastifyInstance } from 'fastify';
import { runInTenantScope } from './tenant-scope.js';
import { callInternalService } from './internal-client.js';
import { PERMISSIONS, requirePermission } from './rbac.js';
import { recordSources, registerReference } from './record-reference.js';

const overrides = new Map([['TASK','activity'],['ORDER','salesOrder'],['RFQ','rFQ'],['WORKFLOW','workflowTemplate']]);
type Reader = {findMany(query: unknown): Promise<Array<Record<string,string>>>};
const key = /^[a-zA-Z0-9_-]{1,160}$/;

type Source = [string, string?];
const batchSize = 50;
const cycleMs = 30 * 60_000;
const activeMs = 2 * cycleMs;
const retryDelay = (failures: number) => Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6));

function readerFor(scoped: object, kind: string) {
  return (scoped as Record<string, Reader>)[overrides.get(kind) ?? kind.toLowerCase()];
}
function sourcePage(reader: Reader, tenantId: string, [kind, field]: Source, limit: number, after?: string) {
  return reader.findMany({
    where: { tenantId, ...(after ? { id: { gt: after } } : {}),
      ...(kind === 'TASK' ? { type: 'TASK' } : kind === 'ACTIVITY' ? { type: { not: 'TASK' } } : {}) },
    orderBy: { id: 'asc' }, take: limit + 1,
    select: { id: true, ...(field ? { [field]: true } : {}) },
  });
}

type Progress = { after?: string; next: number; failures: number; completed?: number };
type Workspace = { seen: number; jobs: Map<string, Progress> };

// The source database is the recovery log. Losing a cursor just replays an
// idempotent page. Never enumerate other tenants or use an unscoped connection.
export function referenceScanner(service: string, scoped: object, baseUrl: string) {
  const sources = Object.values(recordSources.get(service) ?? {});
  const workspaces = new Map<string, Workspace>();
  let busy = false;
  function observe(tenantId: string, now = Date.now()) {
    if (!key.test(tenantId)) return;
    const existing = workspaces.get(tenantId);
    if (existing) { existing.seen = now; return; }
    if (workspaces.size >= 2048) {
      for (const [id, w] of workspaces) if (now - w.seen > activeMs) workspaces.delete(id);
      if (workspaces.size >= 2048) return;
    }
    workspaces.set(tenantId, { seen: now, jobs: new Map(sources.map(([kind]) =>
      [kind, { next: now, failures: 0 }])) });
  }
  async function tick(now = Date.now()) {
    if (busy) return;
    busy = true;
    try {
      for (const [tenantId, workspace] of workspaces) {
        if (now - workspace.seen > activeMs) { workspaces.delete(tenantId); continue; }
        const due = [...workspace.jobs].find(([, job]) => job.next <= now);
        if (!due) continue;
        const [kind, job] = due;
        workspaces.delete(tenantId);
        workspaces.set(tenantId, workspace);
        workspace.jobs.delete(kind);
        workspace.jobs.set(kind, job);
        try {
          const source = sources.find(([type]) => type === kind)!;
          const reader = readerFor(scoped, kind);
          if (!reader) throw new Error('Missing reference source');
          const rows = await runInTenantScope({ tenantId }, async () =>
            await sourcePage(reader, tenantId, source, batchSize, job.after));
          const records = rows.slice(0, batchSize).map(row => ({
            entityId: row.id, sourceCode: source[1] ? row[source[1]] || undefined : undefined,
          }));
          if (records.length) {
            if (records.some(row => !row.entityId || !key.test(row.entityId))) throw new Error('Invalid record');
            const result = await callInternalService<{success?:boolean; data?:{checked?:number}}>({
              service: 'metadata-service', method: 'POST', baseUrl, tenantId,
              path: '/api/v1/internal/codes/' + kind + '/reconcile',
              body: { tenantId, records }, timeoutMs: 10000,
            });
            if (!result?.success || result.data?.checked !== records.length) throw new Error('Incomplete replay');
          }
          job.failures = 0;
          job.after = rows.length > batchSize ? records[batchSize - 1]!.entityId : undefined;
          if (!job.after) job.completed = now;
          job.next = job.after ? now : now + cycleMs;
        } catch {
          job.failures++;
          job.next = now + retryDelay(job.failures);
          return { kind, failures: job.failures };
        }
        return;
      }
    } finally { busy = false; }
  }
  return { observe, tick, status(tenantId: string, kind: string) {
    const job = workspaces.get(tenantId)?.jobs.get(kind);
    return { completed: job?.completed ?? null, retrying: Boolean(job?.failures), scanning: Boolean(job?.after) };
  }};
}

// Replay only the authenticated tenant's committed identities, including imported records.
// The register enforces uniqueness by tenant, kind and id and never unarchives on replay.
export function registerReferenceRepair(app: FastifyInstance, service: string, scoped: object) {
  const sources = Object.values(recordSources.get(service) ?? {});
  const scanner = process.env.METADATA_SERVICE_URL && sources.length
    ? referenceScanner(service, scoped, process.env.METADATA_SERVICE_URL) : undefined;
  if (scanner) {
    app.addHook('onResponse', async (request, reply) => {
      const user = request.user as { tenantId?: string; sub?: string } | undefined;
      if (user?.tenantId && user.sub && reply.statusCode < 400) scanner.observe(user.tenantId);
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onReady', async () => {
      timer = setInterval(() => {
        void scanner.tick().then(failed => {
          if (failed) app.log.warn(failed, 'Reference recovery will retry the same page');
        }).catch(() => app.log.warn('Reference recovery worker unavailable'));
      }, 3000);
      timer.unref();
    });
    app.addHook('onClose', async () => { clearInterval(timer); });
  }
  app.get('/api/v1/settings/reference-repair', {
    preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
  }, async (req, reply) => {
    const user = req.user as {tenantId?:string;sub?:string;roles?:string[]};
    if (!user?.tenantId || !user.sub || !user.roles?.includes('SUPER_ADMIN')) return reply.code(403).send({success:false});
    const kind = (req.query as {entityType?:string}).entityType;
    if (!kind || !sources.some(([name]) => name === kind)) return reply.code(400).send({success:false});
    reply.header('Cache-Control', 'no-store');
    return {success:true,data:{enabled:!!scanner,...scanner?.status(user.tenantId, kind)}};
  });
  app.post('/api/v1/settings/reference-repair', {
    preHandler:requirePermission(PERMISSIONS.SETTINGS.UPDATE),
  }, async (req,reply)=>{
    const user=req.user as {tenantId?:string;sub?:string;roles?:string[]};
    if (!user?.tenantId || !user.sub || !user.roles?.includes('SUPER_ADMIN')) {
      return reply.code(403).send({success:false});
    }
    const body=req.body as {entityType?:string;after?:string};
    const source=sources.find(([kind])=>kind===body?.entityType);
    if (!source || (body.after!==undefined && (typeof body.after!=='string' || !key.test(body.after)))) {
      return reply.code(400).send({success:false});
    }
    const [entityType,field]=source;
    const url=process.env.METADATA_SERVICE_URL;
    const reader=readerFor(scoped,entityType);
    if(!url || !reader) return reply.code(503).send({success:false});
    const {tenantId,sub:actorId}=user;
    const rows=await sourcePage(reader,tenantId,source,10,body.after);
    let checked=0;
    for(const row of rows.slice(0,10)){
      if(!row.id || !key.test(row.id)) return reply.code(409).send({success:false});
      try {
        await registerReference(url,{tenantId,actorId,entityType,entityId:row.id,sourceCode:field?row[field]||undefined:undefined});
        checked++;
      } catch {
        req.log.warn({entityType,checked},'Filing reconciliation paused');
        return reply.code(503).send({success:false});
      }
    }
    return {success:true,data:{checked,after:rows.length>10?rows[9]!.id:null}};
  });
}
