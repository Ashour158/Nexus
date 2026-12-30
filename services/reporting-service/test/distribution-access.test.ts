import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import * as XLSX from 'xlsx';
import { registerSavedReportsRoutes } from '../src/routes/saved-reports.routes.js';
import { runDueSchedules } from '../src/lib/schedule-runner.js';
import { registerInternalReportingRoutes } from '../../crm-service/src/routes/internal-reporting.routes.js';
import { registerCrmReportsRoutes } from '../../crm-service/src/routes/reports.routes.js';

it('rechecks recipient, field and owner visibility on a saved report across run, schedule, CSV and XLSX', async () => {
  const tenantId = 'sandbox';
  const actor = { sub: 'owner', tenantId, roles: ['DELEGATE'], permissions: ['settings:read','analytics:*','deals:read:own'] };
  let revoked = false;
  let recipientActive = true;
  const report = { id: 'r', name: 'Deal values', tenantId, ownerId: actor.sub, columns: ['id','value','name'],
    objectType: 'deals', isShared: true, filters: [], sortBy: 'name', sortDir: 'asc' };
  let acknowledged = true;
  const schedule = { nextRunAt:new Date(0),lastError:null as string|null,id: 's', isActive: true, lastRunAt: new Date(), tenantId, report, recipients: ['active@example.org','departed@example.org'], cron: '0 0 * * *', format: 'csv' };
  const crm = Fastify();
  const reporting = Fastify();
  const queued: { recipients: string[]; htmlBody: string }[] = [];
  // Six digits, so the amount can never match part of the run time in the download link.
  const amount = 987654;
  const rows = [{ id: 'A', ownerId: 'owner', name: 'Visible', amount }, { id: 'B', ownerId: 'other', name: 'Denied', amount: 200 }];
  const data = {
    deal: { findMany: async ({ where }: { where: { ownerId: { in: string[] } } }) => rows.filter(row => where.ownerId.in.includes(row.ownerId)) },
    fieldPermission: { findMany: async () => revoked ? [{ field: 'amount', canRead: false }] : [] },
  };
  const db = {
    $queryRaw: async () => [{ tenant_id: tenantId }],
    savedReport: { findFirst: async () => report }, reportAuditLog: { create: vi.fn().mockResolvedValue({}) },
    reportSchedule: {
      findMany: async () => schedule.nextRunAt<=new Date()?[{...schedule}]:[],
      findFirst: async () => schedule,
      updateMany: async ({where,data}:{where:Partial<typeof schedule>;data:Partial<typeof schedule>})=>{
        if(where.id!==schedule.id||where.tenantId!==tenantId||!where.isActive||where.nextRunAt!==schedule.nextRunAt||
          (where.lastRunAt&&where.lastRunAt!==schedule.lastRunAt))return {count:0};
        Object.assign(schedule,data);return {count:1};
      },
    },
    biDashboard: { findMany: async () => [] },
    definitionReportSchedule: { findMany: async () => [] }, biReportSchedule: { findMany: async () => [] },
  };
  for (const api of [crm, reporting]) api.addHook('onRequest', async req => { Object.assign(req, { user: actor }); });
  await registerCrmReportsRoutes(crm, data as never);
  await registerInternalReportingRoutes(crm, data as never);
  await registerSavedReportsRoutes(reporting, db as never);
  crm.post('/api/v1/internal/report-audience', async () => ({ success: true, data: [
    { ...actor, email: recipientActive ? 'active@example.org' : null },
    { ...actor, sub: 'departed', permissions: [], email: 'departed@example.org' },
  ] }));
  crm.post('/api/v1/internal/outbox/email-broadcast', async req => {
    queued.push(req.body as typeof queued[number]);
    return {success:true,data:{queued:acknowledged?1:0}};
  });
  try {
    const base = await crm.listen({ host: '127.0.0.1', port: 0 });
    for (const service of ['AUTH','CRM','COMM']) vi.stubEnv(service + '_SERVICE_URL', base);
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'synthetic-report-test');
    const headers = { authorization: 'Bearer scoped' };
    const prefix = '/api/v1/saved-reports/r/';
    const run = async () => (await reporting.inject({ method: 'POST', url: prefix + 'run', headers })).json().data;
    expect((await run()).rows).toEqual([{ id: 'A', value: amount, name: 'Visible' }]);
    revoked = true;
    expect((await run()).rows).toEqual([{ id: 'A', value: null, name: 'Visible' }]);
    const csv = await reporting.inject({ url: prefix + 'export?format=csv', headers });
    expect(csv.body).toContain('"A","","Visible"');
    const xlsx = await reporting.inject({ url: prefix + 'export?format=xlsx', headers });
    const book = XLSX.read(xlsx.rawPayload, { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json(book.Sheets.Report!, { header: 1 })).toEqual([report.columns,['A','','Visible']]);
    const results=await Promise.all([runDueSchedules(db as never),runDueSchedules(db as never)]);
    expect(results.reduce((total,s)=>total+s.savedProcessed,0)).toBe(1);
    expect(schedule.lastError).toBeNull();
    expect(schedule.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    expect(queued).toHaveLength(1);
    expect(queued[0]?.recipients).toEqual(['active@example.org']);
    expect(queued[0]?.htmlBody).toContain('/reports/download');
    expect(queued[0]?.htmlBody).not.toContain('Visible');
    const url = '/api/v1/saved-reports/deliveries/s?model=saved&run=' + encodeURIComponent(schedule.lastRunAt.toISOString()) + '&format=';
    const csvDelivery = await reporting.inject({ url:url+'csv', headers });
    expect(csvDelivery.statusCode).toBe(200);
    expect(csvDelivery.body).toBe(csv.body);
    const file = await reporting.inject({ url:url+'xlsx', headers });
    expect(file.statusCode).toBe(200);
    const delivery = XLSX.read(file.rawPayload, { type:'buffer' });
    expect(XLSX.utils.sheet_to_json(delivery.Sheets.Report!, { header: 1 })).toEqual([report.columns,['A','','Visible']]);
    recipientActive = false;
    expect((await reporting.inject({ url:url+'xlsx', headers })).statusCode).toBe(403);
    expect((await reporting.inject({ url:url+'csv', headers })).statusCode).toBe(403);
    expect(queued[0]?.htmlBody).not.toMatch(/Denied|987,?654/);
    recipientActive=true;
    acknowledged=false;
    schedule.nextRunAt=new Date(0);
    await runDueSchedules(db as never);
    expect(schedule.lastError).toContain('did not confirm');
    const failedUrl='/api/v1/saved-reports/deliveries/s?model=saved&run='+encodeURIComponent(schedule.lastRunAt.toISOString())+'&format=csv';
    expect((await reporting.inject({url:failedUrl,headers})).statusCode).toBe(403);
    expect(schedule.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  } finally {
    await crm.close();
    await reporting.close();
    vi.unstubAllEnvs();
  }
}, 20000);
