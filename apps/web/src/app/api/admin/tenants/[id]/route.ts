import type { NextRequest } from 'next/server';
import { workspaceOverview } from '../overview';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return workspaceOverview(req, (await params).id);
}
