import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';
import { getImportJob } from '@/lib/server/import-jobs';

const DATA_SERVICE = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://localhost:3015');

export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ jobId: string }> }) {
  const params = await pendingParams;
  // CRM imports run synchronously and keep their result in process; everything
  // else is still a data-service job.
  const local = getImportJob(params.jobId);
  if (local) {
    return NextResponse.json({
      status: local.status,
      totalRows: local.total,
      importedRows: local.imported,
      failedRows: local.failed,
      data: local,
    });
  }

  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const res = await fetch(`${DATA_SERVICE}/import/jobs/${encodeURIComponent(params.jobId)}`, {
    headers: { 'x-tenant-id': tenantId, authorization: req.headers.get('authorization') ?? '' },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
