import type { NextRequest } from 'next/server';
import { scheduleRequest } from '../../schedule-api';

export async function GET(req:NextRequest,{params}:{params:Promise<{id:string}>}){
  return scheduleRequest(req,(await params).id,'list');
}

export async function POST(req:NextRequest,{params}:{params:Promise<{id:string}>}){
  return scheduleRequest(req,(await params).id,'create');
}
