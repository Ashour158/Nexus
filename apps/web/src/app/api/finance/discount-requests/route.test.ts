// @vitest-environment node
import { it, expect, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { POST } from './route';

vi.mock('@/lib/server/dev-preview-data', () => ({
  DEV_PREVIEW_ENABLED: false,
  apiError: (message: string) => ({ success: false, error: { message } }),
}));

it('relays a revision-bound rep request without asking the rep to author a policy', async () => {
  const fetchFinance = vi.fn(async (_url:string, _options:RequestInit) =>
    Response.json({success:true,data:{approvalRequestId:'review'}},{status:201}));
  vi.stubGlobal('fetch',fetchFinance);
  try {
    const payload={quoteId:'quote',quoteRevisionId:'current',requestedDiscountPercent:18,
      reasonCode:'COMPETITIVE_MATCH',winningProbabilityIfApproved:70,reasonNotes:'Competing bid'};
    const response=await POST(new Request('https://example.test/api/finance/discount-requests',{
      method:'POST',headers:{authorization:'Bearer synthetic'},body:JSON.stringify(payload),
    }) as NextRequest);
    expect(response.status).toBe(201);
    expect(JSON.parse(String(fetchFinance.mock.calls[0]?.[1].body))).toEqual(payload);
  }finally{vi.unstubAllGlobals()}
});
