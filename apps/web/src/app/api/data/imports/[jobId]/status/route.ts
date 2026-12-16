import { NextRequest } from 'next/server';
import { getImportJob } from '@/lib/server/import-jobs';

const DATA_SERVICE = process.env.DATA_SERVICE_URL || 'http://localhost:3015';

function sseResponse(payload: unknown): Response {
  const body = `data: ${JSON.stringify(payload)}\n\n`;
  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ jobId: string }> }) {
  const params = await pendingParams;
  // A CRM import has already finished by the time the client subscribes, so
  // emit the terminal event straight away instead of proxying a job id the
  // data-service has never seen.
  const local = getImportJob(params.jobId);
  if (local) {
    return sseResponse({
      jobId: local.id,
      status: local.status,
      totalRows: local.total,
      importedRows: local.imported,
      failedRows: local.failed,
    });
  }

  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const upstream = await fetch(`${DATA_SERVICE}/api/v1/imports/${params.jobId}/status`, {
    headers: { 'x-tenant-id': tenantId, authorization: req.headers.get('authorization') ?? '' },
  });
  return new Response(upstream.body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
