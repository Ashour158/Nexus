import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export async function GET(req:NextRequest,{params}:{params:Promise<{id:string}>}) {
  const authorization=req.headers.get('authorization');
  const fail=(status:number)=>NextResponse.json({success:false},{status});
  if(!authorization || !/^Bearer \S+$/i.test(authorization))return fail(401);
  const {id}=await params;
  if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id))return fail(400);
  const query=req.nextUrl.searchParams;
  const limit=Number(query.get('limit')??500),offset=Number(query.get('offset')??0);
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)return fail(400);
  const url=serviceApiBase(process.env.REPORTING_SERVICE_URL,'http://localhost:3021')+'/saved-reports/'+id;
  try {
    const opts:RequestInit={headers:{authorization},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)};
    const [def,run]=await Promise.all([fetch(url,opts),fetch(url+'/run?limit='+limit+'&offset='+offset,{...opts,method:'POST'})]);
    for(const res of [def,run])if(!res.ok)return fail(res.status>=400 && res.status<500?res.status:503);
    const definition=(await def.json()).data;
    const result=(await run.json()).data;
    if(definition?.id!==id || !Array.isArray(result?.rows))return fail(502);
    return NextResponse.json({success:true,data:{...definition,data:result.rows,rows:result.rows,total:result.total??result.rows.length}},
      {headers:{'Cache-Control':'private, no-store'}});
  }catch{return fail(503);}
}
