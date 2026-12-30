import { NextRequest, NextResponse } from 'next/server';
import { DEV_PREVIEW_ENABLED, apiError, apiSuccess, getDevPreviewState } from '@/lib/server/dev-preview-data';

import {forwardCurrency} from '../forward';

export async function PATCH(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  if (DEV_PREVIEW_ENABLED) {
    const state = getDevPreviewState();
    const index = state.currencies.findIndex((currency) => currency.id === params.id);
    if (index === -1) {
      return NextResponse.json(apiError('Currency not found', 'NOT_FOUND'), { status: 404 });
    }
    const base=state.currencies.find(c=>c.isBase);
    if ((body.expectedBase!==undefined && body.expectedBase!==(base?.code ?? null)) ||
        (state.currencies[index]?.isBase && (body.isBase===false || body.isActive===false)))
      return NextResponse.json(apiError('Refresh currency settings before retrying.'),{status:409});
    delete body.expectedBase;
    if (body.isBase) {
      state.currencies = state.currencies.map((currency) => ({ ...currency, isBase: false }));
    }
    state.currencies[index] = { ...state.currencies[index], ...body };
    return NextResponse.json(apiSuccess(state.currencies[index]));
  }

  return forwardCurrency(auth,'PATCH',body,params.id);
}

export async function DELETE(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  if (DEV_PREVIEW_ENABLED) {
    const state = getDevPreviewState();
    if (!state.currencies.some(item=>item.id===params.id && !item.isBase)) return NextResponse.json(apiError('Select an existing non-base currency.'),{status:409});
    state.currencies = state.currencies.filter((currency) => currency.id !== params.id);
    return NextResponse.json(apiSuccess({ id: params.id, deleted: true }));
  }

  return forwardCurrency(auth,'DELETE',undefined,params.id);
}
