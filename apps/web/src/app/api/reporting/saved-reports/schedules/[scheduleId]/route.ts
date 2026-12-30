import type { NextRequest } from 'next/server';
import { scheduleRequest } from '../../schedule-api';

export async function DELETE(req:NextRequest,{params}:{params:Promise<{scheduleId:string}>}){
  return scheduleRequest(req,(await params).scheduleId,'remove');
}
