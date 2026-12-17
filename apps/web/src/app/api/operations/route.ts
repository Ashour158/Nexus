import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

const auth = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');
const crmData = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://data-service:3015');
const integration = serviceApiBase(process.env.INTEGRATION_SERVICE_URL, 'http://integration-service:3012');
const comm = serviceApiBase(process.env.COMM_SERVICE_URL, 'http://comm-service:3009');
const history = auth + '/operations/history';

interface Entry {
  id: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  module?: string;
  createdBy?: string;
  imported?: number;
  failed?: number;
  totalRows?: number;
  entityType?: string;
  entityId?: string;
  sourceKey?: string;
  attempts?: number;
  requestedBy?: string;
  kind?: string;
  summary?: string;
}
interface Log { resourceId: string; userId: string; createdAt: string; action: string }
interface Row {
  source: string; record: string; label: string; status: string; date: string;
  owner?: string; evidence: string; href: string; retry: boolean;
}

async function request(req: NextRequest, url: string, body?: object) {
  const authorization = req.headers.get('authorization');
  if (!authorization) throw new Error('Missing credentials');
  const response = await fetch(url, {
    headers: { authorization, 'content-type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', signal: AbortSignal.timeout(body ? 55000 : 8000),
  });
  if (!response.ok) throw new Error('Service unavailable or access denied');
  const result = await response.json();
  if (result.success === false) throw new Error('Request rejected');
  return result.data;
}

async function records(req: NextRequest) {
  const audit: Log[] = await request(req, history);
  const feeds = [
    ['import', crmData + '/import/jobs?limit=100'],
    ['erp', integration + '/integrations/sync/erp'],
    ['mail', comm + '/outbox?limit=100&campaignOnly=true'],
    ['governance', auth + '/data-ownership/jobs'],
  ];
  const rows: Row[] = [];
  const unavailable: string[] = [];
  await Promise.all(feeds.map(async ([source, url]) => {
    try {
      const payload = await request(req, url);
      const entries: Entry[] = Array.isArray(payload) ? payload : payload.data;
      for (const item of entries) {
        const common = { source, record: item.id, status: item.status, date: item.createdAt || item.updatedAt };
        if (source === 'import') rows.push({ ...common, label: item.module + ' import', owner: item.createdBy,
          evidence: [item.imported, 'of', item.totalRows, 'imported,', item.failed, 'failed'].join(' '),
          href: '/settings/migration', retry: false });
        if (source === 'erp') rows.push({ ...common, label: item.kind + ' ' + item.sourceKey,
          evidence: item.attempts + ' posting attempts', href: '/integrations', retry: item.status === 'FAILED' });
        if (source === 'mail' && item.entityType === 'CAMPAIGN_MEMBER') rows.push({ ...common,
          label: 'Campaign member ' + item.entityId, href: '/campaigns', retry: item.status === 'HELD',
          evidence: item.status === 'HELD' ? 'Consent check unavailable before dispatch' :
            item.status === 'FAILED' ? 'Check provider receipt before resending' : 'Mail queue record' });
        if (source === 'governance') rows.push({ ...common, label: item.kind || 'Data request',
          owner: item.requestedBy, evidence: item.summary || 'Review request in Data Privacy',
          href: '/settings/data-privacy', retry: item.status === 'FAILED' });
      }
    } catch { unavailable.push(source); }
  }));
  return { unavailable, rows: rows.map(row => {
    const events = audit.filter(event => event.resourceId === row.source + '/' + row.record);
    return { ...row, owner: events.find(event => event.action === 'CLAIM')?.userId || row.owner, events };
  }).sort((a,b) => a.date.localeCompare(b.date)) };
}

export async function GET(req: NextRequest) {
  try { return NextResponse.json(await records(req), { headers: { 'Cache-Control': 'no-store' } }); }
  catch { return NextResponse.json({ error: 'Operations history unavailable. Check administrator access.' }, { status: 403 }); }
}

export async function POST(req: NextRequest) {
  try {
    const { source, record, action } = await req.json();
    const row = (await records(req)).rows.find(item => item.source === source && item.record === record);
    if (!row || !['CLAIM','RETRY_REQUESTED'].includes(action) || (action === 'RETRY_REQUESTED' && !row.retry)) {
      return NextResponse.json({ error: 'Action no longer available' }, { status: 409 });
    }
    await request(req, history, { source, record, action });
    if (action === 'RETRY_REQUESTED') {
      const prefix = source === 'erp' ? integration + '/integrations/sync/erp/' :
        source === 'mail' ? comm + '/outbox/campaign/' : auth + '/data-ownership/jobs/';
      await request(req, prefix + encodeURIComponent(record) + '/retry', {});
    }
    return NextResponse.json({ success: true });
  } catch { return NextResponse.json({ error: 'Action could not be confirmed. Refresh the record.' }, { status: 409 }); }
}
