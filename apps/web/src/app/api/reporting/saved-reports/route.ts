import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export {GET} from '../reports/route';

export async function POST(req: NextRequest) {
  const authorization=req.headers.get('authorization');
  if(!authorization||!/^Bearer \S+$/i.test(authorization))return NextResponse.json({success:false},{status:401});
  const base=serviceApiBase(process.env.REPORTING_SERVICE_URL,'http://localhost:3021');
  try {
    const res=await fetch(base+'/saved-reports',{
      method:'POST', headers:{authorization,'Content-Type':'application/json'},body:await req.text(),
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(14000),
    });
    if(!res.ok)return NextResponse.json({success:false},{status:res.status>=500?503:res.status});
    return NextResponse.json(await res.json(),{status:res.status,headers:{'Cache-Control':'private, no-store'}});
  }catch{return NextResponse.json({success:false},{status:503});}
}
