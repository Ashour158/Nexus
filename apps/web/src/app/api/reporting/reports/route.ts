import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export async function GET(req: NextRequest) {
  const authorization=req.headers.get('authorization');
  if(!authorization || !/^Bearer \S+$/i.test(authorization))return NextResponse.json({success:false,error:'Please sign in again.'},{status:401});
  const base=serviceApiBase(process.env.REPORTING_SERVICE_URL,'http://localhost:3021');
  const url=new URL(base+'/saved-reports');
  for(const key of ["page", "limit", "folderId", "isShared"]) {
    const value=req.nextUrl.searchParams.get(key);
    if(value!==null)url.searchParams.set(key,value);
  }
  try {
    const response=await fetch(url.toString(),{headers:{Authorization:authorization},
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(14000)});
    const data=await response.json();
    if(response.status>=500)throw new Error();
    return NextResponse.json(data,{status:response.status,headers:{'Cache-Control':'private, no-store'}});
  } catch {
    return NextResponse.json({success:false,error:'Reporting data unavailable. Retry shortly.'},{status:503});
  }
}
