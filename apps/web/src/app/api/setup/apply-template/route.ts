import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';
import { describeTemplate, getSetupTemplate, type SetupTemplate, type TemplateField } from '@/config/setup-templates';

/**
 * Applies one industry setup template to the caller's tenant.
 *
 * Every step calls a service endpoint that exists in the repo today:
 *   POST {CRM}/api/v1/pipelines            (stages created inline — CreatePipelineSchema)
 *   POST {META}/api/v1/custom-modules      then .../:moduleId/fields
 *   POST {REPORTING}/api/v1/saved-reports
 *
 * It is deliberately not transactional across services: if a step fails, the
 * response says exactly which step failed and lists what was already created, so
 * the setup screen can show a truthful partial result instead of claiming a
 * clean run. Half a template is recoverable; a silent half is not.
 */

const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';
const METADATA_SERVICE = process.env.METADATA_SERVICE_URL || 'http://localhost:3004';
const REPORTING_SERVICE = process.env.REPORTING_SERVICE_URL || 'http://localhost:3021';

interface StepResult {
  step: string;
  label?: string;
  status: 'created' | 'reused' | 'failed';
  id?: string;
  error?: string;
}

interface Manifest {
  templateId: string;
  steps: StepResult[];
  created: {
    pipeline: number;
    stages: number;
    modules: number;
    fields: number;
    reports: number;
  };
}

function headers(req: NextRequest): HeadersInit {
  return {
    'x-tenant-id': req.headers.get('x-tenant-id') || 'default',
    authorization: req.headers.get('authorization') ?? '',
    'content-type': 'application/json',
  };
}

async function call(
  url: string,
  init: { method: string; headers: HeadersInit; body?: unknown }
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { ok: res.ok, status: res.status, body: parsed };
}

function idOf(body: unknown): string | undefined {
  if (body && typeof body === 'object') {
    const data = (body as { data?: unknown }).data;
    if (data && typeof data === 'object' && 'id' in data) {
      return String((data as { id: unknown }).id);
    }
  }
  return undefined;
}

function messageOf(body: unknown): string | undefined {
  if (body && typeof body === 'object') {
    const error = (body as { error?: unknown }).error;
    if (error && typeof error === 'object' && 'message' in error) {
      return String((error as { message: unknown }).message);
    }
    if (typeof error === 'string') return error;
  }
  return undefined;
}

export async function POST(req: NextRequest) {
  let payload: { templateId?: string };
  try {
    payload = (await req.json()) as { templateId?: string };
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_BODY', message: 'Expected { templateId }' } },
      { status: 400 }
    );
  }

  const template = payload.templateId ? getSetupTemplate(payload.templateId) : undefined;
  if (!template) {
    return NextResponse.json(
      { success: false, error: { code: 'UNKNOWN_TEMPLATE', message: `No template "${payload.templateId}"` } },
      { status: 404 }
    );
  }

  const h = headers(req);
  const manifest: Manifest = {
    templateId: template.id,
    steps: [],
    created: { pipeline: 0, stages: 0, modules: 0, fields: 0, reports: 0 },
  };

  let deniedStatus: number | undefined;
  const appliedStages = new Map<string,string>();
  const audit = async (status: 'started' | 'completed' | 'interrupted') => {
    const auth = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');
    const res = await call(auth + '/audit-logs/setup-template', {
      method: 'POST', headers: h, body: {
        template: template.id, status,
        objects: manifest.steps.flatMap(({step, label, status, id}) => [
          {label:label ?? step, status, id},
          ...(step === 'pipeline' && status !== 'failed'
            ? template.pipeline.stages.map(stage => ({label:'Stage · ' + stage.name, status, id:appliedStages.get(stage.name)})) : []),
        ]),
      },
    });
    if (res.status === 403 || res.status === 401) deniedStatus = res.status;
    if (!res.ok) throw new Error('Unable to record setup history. Confirm super administrator access and retry.');
  };
  const fail = async (step: string, detail: string) => {
    manifest.steps.push({ step, status: 'failed', error: detail });
    if (step !== 'Setup history') {
      try { await audit('interrupted'); } catch { detail += ' The interruption could not be logged.'; }
    }
    return NextResponse.json(
      { success: false, error: { code: 'TEMPLATE_STEP_FAILED', message: `${step}: ${detail}` }, data: manifest },
      { status: deniedStatus ?? 502 }
    );
  };

  // Inspect existing records first. A name alone is never proof of a match.
  // Install the pipeline last, so a failed field or report cannot open sales.
  const pipelines = CRM_SERVICE + '/api/v1/pipelines';
  const modules = METADATA_SERVICE + '/api/v1/custom-modules';
  const reports = REPORTING_SERVICE + '/api/v1/saved-reports';
  type Row = Record<string, unknown> & { id: string };
  const fieldType: Record<TemplateField['type'], string> = {
    select: 'PICKLIST', textarea: 'TEXT', text: 'TEXT', date: 'DATE', number: 'NUMBER', checkbox: 'BOOLEAN',
  };
  let step = 'preflight';
  async function list(url: string): Promise<Row[]> {
    const res = await call(url, { method: 'GET', headers: h });
    const rows = (res.body as {data?: unknown})?.data;
    if (!res.ok || !Array.isArray(rows)) throw new Error(messageOf(res.body) ?? 'Cannot inspect existing records.');
    return rows;
  }
  function match(rows: Row[], spec: Record<string, unknown>, key: string) {
    const matches = rows.filter(row => row[key] === spec[key]);
    if (!matches.length) return;
    if (matches.length > 1 || !matches[0].id ||
        Object.entries(spec).some(([k, v]) => JSON.stringify(matches[0][k]) !== JSON.stringify(v))) {
      throw new Error('An existing record named ' + spec[key] + ' differs from this template. Review before continuing.');
    }
    return matches[0].id;
  }
  async function ensure(url: string, body: Record<string, unknown>, existing?: string) {
    const label = String(body.label ?? body.name ?? step);
    if (existing) {
      manifest.steps.push({ step, label, status: 'reused', id: existing });
      return existing;
    }
    const res = await call(url, { method: 'POST', headers: h, body });
    const id = idOf(res.body);
    if (!res.ok || !id) throw new Error(messageOf(res.body) ?? 'Could not verify this step.');
    if (step === 'pipeline') {
      const rows = (res.body as {data?:{stages?:{name:string;id:string}[]}}).data?.stages ?? [];
      for (const stage of rows) appliedStages.set(stage.name, stage.id);
    }
    manifest.steps.push({ step, label, status: 'created', id });
    return id;
  }
  try {
    step = 'Setup history';
    await audit('started');
    step = 'pipeline preflight';
    const pipe = await list(pipelines + '?setup=true');
    const stages = (rows: Array<{name: string; order: number; probability: number; isWon?: boolean; isLost?: boolean}>) =>
      rows.map(s => ({ name: s.name, order: s.order, probability: s.probability, isWon: !!s.isWon, isLost: !!s.isLost }));
    const pipelineId = match(pipe.map(row => ({ ...row, stages: stages((row.stages ?? []) as typeof template.pipeline.stages) })),
      { ...template.pipeline, stages: stages(template.pipeline.stages) }, 'name');
    if (pipelineId) {
      const rows = pipe.find(p => p.id === pipelineId)?.stages as {name:string; id:string}[];
      for (const stage of rows) appliedStages.set(stage.name, stage.id);
    }
    step = 'module preflight';
    const types = await list(modules);
    step = 'report preflight';
    const saved = await list(reports);
    const needed = template.modules.filter(mod => !types.some(row => row.apiName === mod.name)).length;
    if (needed > 0) {
      step = 'record type capacity';
      const response = await call(modules + '/capacity', { method: 'GET', headers: h });
      const capacity = (response.body as {data?: {allowed: boolean; mode: string; used: number; limit: number}})?.data;
      if (!response.ok || !capacity || !['hard', 'soft'].includes(capacity.mode) ||
          !Number.isFinite(capacity.limit) || !Number.isFinite(capacity.used)) {
        throw new Error('Unable to verify plan capacity. Retry before applying the template.');
      }
      if (capacity.mode === 'hard' && (!capacity.allowed || capacity.limit - capacity.used < needed)) {
        throw new Error('Your plan needs room for ' + needed + ' additional record types. Review plan limits before retrying.');
      }
    }
    const moduleIds: string[] = [];
    for (const recordType of template.modules) {
      step = 'module:' + recordType.name;
      const spec = { apiName: recordType.name, label: recordType.label, pluralLabel: recordType.pluralLabel, isActive: true };
      const found = match(types, spec, 'apiName');
      const id = await ensure(modules, spec, found);
      moduleIds.push(id);
      if (!found) manifest.created.modules++;
      const url = modules + '/' + encodeURIComponent(id) + '/fields';
      const existing = found ? await list(url) : [];
      const fields = recordType.fields.map(({ name, label, type, options, required }) => {
        const body = { apiName: name, label, type: fieldType[type], required: !!required, ...(options && { options }) };
        return { body, prior: match(existing, body, 'apiName') };
      });
      for (const { body, prior } of fields) {
        step = 'field:' + recordType.name + '.' + body.apiName;
        await ensure(url, body, prior);
        if (!prior) manifest.created.fields++;
      }
    }
    for (const report of template.reports) {
      step = 'report:' + report.name;
      // Grouped results contain the key and aggregate, never raw row fields.
      const columns = [report.groupBy, report.metric];
      const spec = { name: report.name, description: report.description,
        objectType: report.entity === 'custom' ? 'custom:' + moduleIds[0] : report.entity,
        columns, filters: [], groupBy: report.groupBy, sortBy: report.groupBy, isShared: true };
      const found = match(saved, spec, 'name');
      await ensure(reports, spec, found);
      if (!found) manifest.created.reports++;
    }
    step = 'pipeline';
    await ensure(pipelines, { ...template.pipeline }, pipelineId);
    if (!pipelineId) {
      manifest.created.pipeline++;
      manifest.created.stages += template.pipeline.stages.length;
    }
    step = 'Setup history';
    await audit('completed');
  } catch (error) {
    return fail(step, error instanceof Error ? error.message : 'Setup could not finish. Retry to resume.');
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        ...manifest,
        template: { id: template.id, name: template.name, nameAr: template.nameAr },
        summary: describeTemplate(template),
      },
    },
    { status: 201 }
  );
}

export async function GET() {
  const { SETUP_TEMPLATES } = await import('@/config/setup-templates');
  return NextResponse.json({
    success: true,
    data: SETUP_TEMPLATES.map((t: SetupTemplate) => ({
      id: t.id,
      name: t.name,
      nameAr: t.nameAr,
      description: t.description,
      fits: t.fits,
      creates: describeTemplate(t),
    })),
  });
}
