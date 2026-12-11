import { NextRequest, NextResponse } from 'next/server';
import { describeTemplate, getSetupTemplate, type SetupTemplate } from '@/config/setup-templates';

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
  status: 'created' | 'failed';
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

  const fail = (step: string, detail: string) => {
    manifest.steps.push({ step, status: 'failed', error: detail });
    return NextResponse.json(
      { success: false, error: { code: 'TEMPLATE_STEP_FAILED', message: `${step}: ${detail}` }, data: manifest },
      { status: 502 }
    );
  };

  // 1. Pipeline (stages inline, as CreatePipelineSchema expects).
  const pipelineRes = await call(`${CRM_SERVICE}/api/v1/pipelines`, {
    method: 'POST',
    headers: h,
    body: {
      name: template.pipeline.name,
      currency: template.pipeline.currency,
      stages: template.pipeline.stages,
    },
  });
  if (!pipelineRes.ok) return fail('pipeline', messageOf(pipelineRes.body) ?? `HTTP ${pipelineRes.status}`);
  const pipelineId = idOf(pipelineRes.body);
  manifest.steps.push({ step: 'pipeline', status: 'created', id: pipelineId });
  manifest.created.pipeline += 1;
  manifest.created.stages += template.pipeline.stages.length;

  // 2. Custom record types and their fields.
  // `module` is the CommonJS global inside a Next route file; the record type from
  // the template is a `recordType` here (@next/next/no-assign-module-variable).
  for (const recordType of template.modules) {
    const moduleRes = await call(`${METADATA_SERVICE}/api/v1/custom-modules`, {
      method: 'POST',
      headers: h,
      body: {
        name: recordType.name,
        label: recordType.label,
        pluralLabel: recordType.pluralLabel,
      },
    });
    if (!moduleRes.ok) return fail(`module:${recordType.name}`, messageOf(moduleRes.body) ?? `HTTP ${moduleRes.status}`);
    const moduleId = idOf(moduleRes.body);
    manifest.steps.push({ step: `module:${recordType.name}`, status: 'created', id: moduleId });
    manifest.created.modules += 1;

    for (const field of recordType.fields) {
      const fieldRes = await call(
        `${METADATA_SERVICE}/api/v1/custom-modules/${moduleId}/fields`,
        { method: 'POST', headers: h, body: field }
      );
      if (!fieldRes.ok) {
        return fail(`field:${recordType.name}.${field.name}`, messageOf(fieldRes.body) ?? `HTTP ${fieldRes.status}`);
      }
      manifest.steps.push({ step: `field:${recordType.name}.${field.name}`, status: 'created' });
      manifest.created.fields += 1;
    }
  }

  // 3. The reports the template promises.
  for (const report of template.reports) {
    const reportRes = await call(`${REPORTING_SERVICE}/api/v1/saved-reports`, {
      method: 'POST',
      headers: h,
      body: {
        name: report.name,
        description: report.description,
        entity: report.entity,
        ...(report.groupBy ? { groupBy: report.groupBy } : {}),
        ...(report.metric ? { metric: report.metric } : {}),
      },
    });
    if (!reportRes.ok) return fail(`report:${report.name}`, messageOf(reportRes.body) ?? `HTTP ${reportRes.status}`);
    manifest.steps.push({ step: `report:${report.name}`, status: 'created', id: idOf(reportRes.body) });
    manifest.created.reports += 1;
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
