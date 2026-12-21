import type { NextRequest } from 'next/server';
import { workspaceOverview } from './overview';

export function GET(req: NextRequest) {
  return workspaceOverview(req);
}
