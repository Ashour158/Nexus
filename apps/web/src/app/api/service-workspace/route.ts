import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

async function handle(req:NextRequest) {
  const authorization=req.headers.get('authorization');
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) return NextResponse.json({success:false},{status:401});
  const base=serviceApiBase(process.env.AUTH_SERVICE_URL,'http://auth-service:3000');
  const list=req.method==='GET' && req.nextUrl.searchParams.get('agents')==='1';
  try {
    const response=await fetch(base+'/service-workspace'+(list?'/agents':''),{
      method:req.method,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{Authorization:authorization,'Content-Type':'application/json'},
      body:req.method==='POST'?JSON.stringify(await req.json()):undefined,
    });
    return NextResponse.json(await response.json(),{status:response.status,headers:{'Cache-Control':'private, no-store'}});
  } catch {return NextResponse.json({success:false},{status:503});}
}
export {handle as GET,handle as POST};
