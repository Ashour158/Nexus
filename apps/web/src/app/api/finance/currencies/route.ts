import { NextRequest, NextResponse } from 'next/server';
import { DEV_PREVIEW_ENABLED, apiSuccess, createId, getDevPreviewState } from '@/lib/server/dev-preview-data';

import {forwardCurrency} from './forward';

export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  if (DEV_PREVIEW_ENABLED) {
    return NextResponse.json(apiSuccess(getDevPreviewState().currencies));
  }

  return forwardCurrency(auth,'GET');
}

export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  if (DEV_PREVIEW_ENABLED) {
    const state = getDevPreviewState();
    const code=String(body.code ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return NextResponse.json({success:false,error:{message:'Choose a currency.'}},{status:400});
    if (state.currencies.some(row=>row.code===code || (body.initialBaseOnly && row.isActive && row.isBase))) {
      return NextResponse.json({success:false,error:{message:'Currency settings changed. Refresh before retrying.'}},{status:409});
    }
    const currency = {
      id: createId('cur'),
      code,
      name: String(body.name ?? body.code ?? 'Currency'),
      symbol: String(body.symbol ?? body.code ?? '$'),
      decimalPlaces: Number(body.decimalPlaces ?? 2),
      isBase: Boolean(body.isBase),
      isActive: true,
    };
    if (currency.isBase) {
      state.currencies = state.currencies.map((item) => ({ ...item, isBase: false }));
    }
    state.currencies.unshift(currency);
    return NextResponse.json(apiSuccess(currency), { status: 201 });
  }

  return forwardCurrency(auth,'POST',body);
}
