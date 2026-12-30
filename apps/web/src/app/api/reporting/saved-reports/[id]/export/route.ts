import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export async function GET(req: NextRequest, {params}: {params:Promise<{id:string}>}) {
  const authorization=req.headers.get('authorization');
  const fail=(status:number)=>NextResponse.json({success:false},{status});
  if(!authorization||!/^Bearer \S+$/i.test(authorization))return fail(401);
  const {id}=await params;
  const format=req.nextUrl.searchParams.get('format')??'csv';
  if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id)||(format!=='xlsx'&&format!=='csv'))return fail(400);
  const base=serviceApiBase(process.env.REPORTING_SERVICE_URL,'http://localhost:3021');
  try{
    const res=await fetch(base+'/saved-reports/'+id+'/export?format='+format,{
      headers:{authorization},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000),
    });
    if(!res.ok)return fail(res.status>=400&&res.status<500?res.status:503);
    const type=res.headers.get('content-type')??'';
    if(!type.toLowerCase().startsWith(format==='csv'?'text/csv':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'))return fail(502);
    return new NextResponse(await res.arrayBuffer(),{headers:{
      'Content-Type':type,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
      'Content-Disposition':'attachment; filename="report-'+id+'.'+format+'"',
    }});
  }catch{return fail(503);}
}
