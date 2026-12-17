import { NextRequest, NextResponse } from 'next/server';
import { POST as submitImport } from '../../data/imports/route';

export async function POST(req: NextRequest) {
  if (!req.headers.get('authorization')) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const form = await req.formData();
  form.set('module', 'contacts');
  const headers = new Headers(req.headers);
  headers.delete('content-type');
  headers.delete('content-length');
  return submitImport(new NextRequest(req.url, { method: 'POST', headers, body: form }));
}
