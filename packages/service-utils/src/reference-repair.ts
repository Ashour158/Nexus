import type { FastifyInstance } from 'fastify';
import { activeTenants } from './prisma-tenant.js';
import { rawClientOf, runInTenantScope } from './tenant-scope.js';
import { callInternalService } from './internal-client.js';
import { PERMISSIONS, requirePermission } from './rbac.js';
import { recordSources, registerReference } from './record-reference.js';

const overrides = new Map([
  ['TASK','activity'], ['ORDER','salesOrder'], ['RFQ','rFQ'], ['WORKFLOW','workflowTemplate'],
  ['FINANCE_SUBSCRIPTION','subscription'], ['PRODUCT_KIT','productKit'], ['DISCOUNT_REQUEST','discountRequest'],
  ['COMMISSION','commissionRecord'], ['INVOICE_CREDIT','invoiceCredit'], ['JOURNEY','marketingJourney'],
  ['WORKFLOW_JOURNEY','journey'], ['COMMAND_JOURNEY','commandJourney'], ['AUTOMATION_RULE','automationRule'],
]);
const held = new Set(['ACCOUNT','CONTACT','LEAD','DEAL']);
const softDeleted = new Set([...held,'ACTIVITY','TASK','CONTRACT','PRODUCT_KIT','RFQ','CAMPAIGN','SEGMENT','SUBSCRIPTION','TICKET']);
const statusArchived = new Set(['CAMPAIGN','SEGMENT','JOURNEY','WORKFLOW_JOURNEY','COMMAND_JOURNEY']);
const reviewStates = new Set(['missing','archived','changed','matched','conflict','uncoded']);
type Filing = { entityId: string; code: string | null; status: string };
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
function sourcePage(reader: Reader, tenantId: string, [kind, field]: Source, limit: number, after?: string, review = false) {
  const hold = held.has(kind);
  const deleted = softDeleted.has(kind);
  const archived = kind === 'QUOTE';
  // Read held and archived sources only during a review. Explicit deletedAt
  // bypasses the service's soft-delete filter without removing tenant scope.
  const flags = {
    ...(hold ? {archiveHeldAt: true} : {}),
    ...(deleted ? {deletedAt: true} : {}),
    ...(archived ? {archivedAt: true} : {}),
    ...(statusArchived.has(kind) ? {status: true} : {}),
  };
  return reader.findMany({
    where: { tenantId,
      ...(deleted ? {deletedAt: review ? {} : null} : {}),
      ...(hold && !review ? {archiveHeldAt: null} : {}),
      ...(archived && !review ? {archivedAt: null} : {}),
      ...(statusArchived.has(kind) && !review ? {status: {not:'ARCHIVED'}} : {}),
      ...(after ? { id: { gt: after } } : {}),
      ...(kind === 'TASK' ? { type: 'TASK' } : kind === 'ACTIVITY' ? { type: { not: 'TASK' } } : {}) },
    orderBy: { id: 'asc' }, take: limit + 1,
    select: { id: true, ...(field ? { [field]: true } : {}), ...(review ? flags : {}) },
  });
}

type Progress = { after?: string; next: number; failures: number; completed?: number };
type Workspace = { seen: number; jobs: Map<string, Progress> };

// The source database is the recovery log. Losing a cursor just replays an
// idempotent page. Read each source page under its own tenant binding.
export function referenceScanner(service: string, scoped: object, baseUrl: string) {
  const sources = Object.values(recordSources.get(service) ?? {});
  const workspaces = new Map<string, Workspace>();
  let busy = false;
  let discovering = false;
  let discoveryAvailable: boolean | undefined;
  async function discover() {
    if (discovering) return;
    discovering = true;
    try {
      // Use the platform's tenant-ID-only function. Never use a raw client for record reads.
      const tables = new Set(sources.map(([kind]) => {
        const model = overrides.get(kind) ?? kind.toLowerCase();
        return model.charAt(0).toUpperCase()+model.slice(1);
      }));
      const raw = rawClientOf(scoped);
      for (const table of tables) {
        const tenants = await activeTenants(raw, table);
        for (const id of tenants) observe(id, Date.now(), true);
      }
      discoveryAvailable = true;
    } catch {
      discoveryAvailable = false;
    } finally { discovering = false; }
    return discoveryAvailable;
  }
  function observe(tenantId: string, now = Date.now(), discovered = false) {
    if (!key.test(tenantId)) return;
    const existing = workspaces.get(tenantId);
    if (existing) { existing.seen = now; return; }
    if (!discovered && workspaces.size >= 2048) {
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
  return { observe, tick, discover, status(tenantId: string, kind: string) {
    const job = workspaces.get(tenantId)?.jobs.get(kind);
    return { discoveryAvailable, completed: job?.completed ?? null, retrying: Boolean(job?.failures), scanning: Boolean(job?.after) };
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
    let discovery: ReturnType<typeof setInterval> | undefined;
    const refresh = () => {
      void scanner.discover().then(available => {
        if (available === false) app.log.warn('Filing tenant discovery unavailable. Active sessions will still trigger recovery.');
      });
    };
    app.addHook('onReady', async () => {
      refresh();
      discovery = setInterval(refresh, cycleMs / 2);
      discovery.unref();
      timer = setInterval(() => {
        void scanner.tick().then(failed => {
          if (failed) app.log.warn(failed, 'Reference recovery will retry the same page');
        }).catch(() => app.log.warn('Reference recovery worker unavailable'));
      }, 3000);
      timer.unref();
    });
    app.addHook('onClose', async () => { clearInterval(timer); clearInterval(discovery); });
  }
  app.get('/api/v1/settings/reference-repair', {
    preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
  }, async (req, reply) => {
    const user = req.user as {tenantId?:string;sub?:string;roles?:string[]};
    if (!user?.tenantId || !user.sub || !user.roles?.includes('SUPER_ADMIN')) return reply.code(403).send({success:false});
    const { entityType: kind, inspect, after } = req.query as {
      entityType?: string; inspect?: string; after?: string;
    };
    const source = sources.find(([name]) => name === kind);
    if (!kind || !source || (inspect !== undefined && inspect !== 'filings') ||
        (after !== undefined && (typeof after !== 'string' || !key.test(after)))) {
      return reply.code(400).send({success:false});
    }
    reply.header('Cache-Control', 'no-store');
    if (inspect === 'filings') {
      const {tenantId} = user;
      const baseUrl = process.env.METADATA_SERVICE_URL;
      const reader = readerFor(scoped, kind);
      const unavailable = () => reply.code(503).send({success:false,error:{
        code:'FILING_REVIEW_UNAVAILABLE', message:'Could not compare the source and register. Retry the review.',
      }});
      if (!baseUrl || !reader) return unavailable();
      try {
        const rows = await sourcePage(reader, tenantId, source, batchSize, after, true);
        const group = rows.slice(0, batchSize);
        const field = source[1];
        const records = group.map(row => ({entityId:row.id,sourceCode:field ? row[field] || undefined : undefined}));
        if (!records.length) return {success:true,data:{entries:[], after:null}};
        const result = await callInternalService<{success?:boolean;data?:{entries?:Filing[]}}>({
          service:'metadata-service', baseUrl, tenantId, method:'POST', timeoutMs:5000,
          path:'/api/v1/internal/codes/' + kind + '/reconcile',
          body:{tenantId,inspectFilings:true,records},
        });
        const entries = result?.data?.entries;
        if (result?.success !== true || !Array.isArray(entries) || entries.length !== records.length ||
            entries.some((item,i) => item?.entityId !== records[i]!.entityId || !reviewStates.has(item.status) ||
              !(item.code === null || typeof item.code === 'string'))) return unavailable();
        return {success:true,data:{
          entries:entries.map(({entityId,code,status},i) => ({
            entityId, code, status, sourceCode:records[i]!.sourceCode ?? null,
            source:group[i]!.archiveHeldAt ? 'held' : group[i]!.deletedAt || group[i]!.archivedAt || group[i]!.status === 'ARCHIVED' ? 'archived' : 'active',
          })),
          after:rows.length > batchSize ? group[batchSize - 1]!.id : null,
        }};
      } catch {
        req.log.warn({kind}, 'Reference inventory unavailable');
        return unavailable();
      }
    }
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
