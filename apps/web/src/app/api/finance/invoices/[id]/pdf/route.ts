import { NextRequest, NextResponse } from 'next/server';

const FINANCE = process.env.FINANCE_SERVICE_URL || (process.env.NODE_ENV === 'development' ? 'http://localhost:3002' : 'http://finance-service:3002');

export async function GET(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const tenantId = req.headers.get('x-tenant-id');
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const headers: Record<string, string> = { authorization: auth };
  if (tenantId) headers['x-tenant-id'] = tenantId;

  const res = await fetch(`${FINANCE}/api/v1/invoices/${encodeURIComponent(params.id)}/pdf`, { headers, cache: 'no-store' });
  if (!res.ok || !res.headers.get('content-type')?.startsWith('application/pdf')) {
    return NextResponse.json({ error: 'PDF generation failed' }, { status: res.ok ? 502 : res.status });
  }

  const filename = res.headers.get('content-disposition')?.match(/filename="([A-Za-z0-9_. -]{1,120}\.pdf)"/i)?.[1] ?? 'invoice.pdf';
  const pdfBuffer = await res.arrayBuffer();
  return new NextResponse(pdfBuffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
