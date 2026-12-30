import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

async function proxy(req:NextRequest) {
  const auth=req.headers.get('authorization');
  if (!auth || !/^Bearer \S+$/i.test(auth)) return NextResponse.json({success:false},{status:401});
  const item=['PATCH','DELETE'].includes(req.method);
  const id=req.nextUrl.searchParams.get('id');
  if (item && (!id || !/^[a-zA-Z0-9_-]+$/.test(id))) return NextResponse.json({success:false},{status:400});
  const base=serviceApiBase(process.env.FINANCE_SERVICE_URL,'http://finance-service:3002');
  try {
    const res=await fetch(base+'/product-kits'+(item?'/'+id:''),{
      method:req.method,headers:{Authorization:auth,...(['POST','PATCH'].includes(req.method)?{'Content-Type':'application/json'}:{})},
      body:['POST','PATCH'].includes(req.method)?await req.text():undefined,
      cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000),
    });
    return NextResponse.json(await res.json(),{status:res.status,headers:{'Cache-Control':'private, no-store'}});
  } catch {
    return NextResponse.json({success:false,error:{message:'Kit service unavailable. Refresh to verify before retrying.'}},{status:503});
  }
}
export {proxy as GET,proxy as POST,proxy as PATCH,proxy as DELETE};
