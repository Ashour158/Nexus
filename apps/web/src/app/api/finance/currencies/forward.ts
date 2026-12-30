import { NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export async function forwardCurrency(auth:string|null, method:'GET'|'POST'|'PATCH'|'DELETE', body?:unknown, id?:string) {
  if (!auth || !/^Bearer \S+$/i.test(auth)) return NextResponse.json({success:false,error:{message:'Sign in again.'}},{status:401});
  if (id!==undefined && !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return NextResponse.json({success:false},{status:400});
  const base=serviceApiBase(process.env.FINANCE_SERVICE_URL,'http://finance-service:3002');
  const headers={'Cache-Control':'private, no-store'};
  try {
    const res=await fetch(base+'/currencies'+(id?'/'+id:''),{
      method,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:auth,'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    return NextResponse.json(await res.json(),{status:res.status,headers});
  }catch{
    return NextResponse.json({success:false,error:{message:method==='GET'?'Currency settings are unavailable.':'Could not verify this change. Reload currency settings before retrying.'}},{status:503,headers});
  }
}
