import {NextRequest,NextResponse} from 'next/server';
import {serviceApiBase} from '@/lib/server/service-url';

export async function scheduleRequest(req:NextRequest,id:string,action:'list'|'create'|'remove'|'download'){
  const authorization=req.headers.get('authorization');
  const fail=(status:number)=>NextResponse.json({success:false},{status,headers:{'Cache-Control':'private, no-store'}});
  if(!authorization||!/^Bearer \S+$/i.test(authorization))return fail(401);
  if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id))return fail(400);
  const base=serviceApiBase(process.env.REPORTING_SERVICE_URL,'http://localhost:3021')+'/saved-reports/';
  const query=req.nextUrl.searchParams;
  const format=query.get('format')??'';
  const run=query.get('run')??'';
  const model=query.get('model')??'';
  if(action==='download'&&(!['csv','xlsx'].includes(format)||!['saved','definition','bi'].includes(model)||!Number.isFinite(Date.parse(run))))return fail(400);
  const url=action==='download'?'deliveries/'+id+'?'+new URLSearchParams({format,model,run}):
    action==='remove'?'schedules/'+id:id+'/schedules';
  try{
    const res=await fetch(base+url,{
      method:action==='remove'?'DELETE':action==='create'?'POST':'GET',
      headers:{authorization,...(action==='create'?{'Content-Type':'application/json'}:{})},
      ...(action==='create'?{body:await req.text()}:{}),
      cache:'no-store',redirect:'error',signal:AbortSignal.timeout(25000),
    });
    if(!res.ok)return fail(res.status>=400&&res.status<500?res.status:503);
    if(action==='download'){
      const type=res.headers.get('content-type')??'';
      if(!type.toLowerCase().startsWith(format==='csv'?'text/csv':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')||
        !res.headers.get('content-disposition')?.startsWith('attachment'))return fail(502);
      return new NextResponse(await res.arrayBuffer(),{headers:{
        'Content-Type':type,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
        'Content-Disposition':'attachment; filename="scheduled-report.'+format+'"',
      }});
    }
    return NextResponse.json(await res.json(),{status:res.status,headers:{'Cache-Control':'private, no-store'}});
  }catch{return fail(503);}
}
