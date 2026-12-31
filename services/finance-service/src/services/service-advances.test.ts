import { expect, it, vi } from 'vitest';
import { decideAdvance, requireCoveredAdvances, requireSettledAdvances } from './service-advances.js';

it('refuses cancellation until order deposits have been reconciled',async ()=>{
  const findFirst=vi.fn().mockResolvedValueOnce({id:'open'}).mockResolvedValueOnce(null);
  const tx={serviceAdvance:{findFirst}} as never;
  await expect(requireSettledAdvances(tx,'tenant','order')).rejects.toThrow(/deposits/);
  expect(findFirst).toHaveBeenCalledWith({where:{tenantId:'tenant',orderId:'order',
    status:{notIn:['CANCELLED','REFUNDED']}},select:{id:true}});
  await expect(requireSettledAdvances(tx,'tenant','order')).resolves.toBeUndefined();
});
it('refuses independent verification on a cancelled order without writing or publishing',async ()=>{
  const update=vi.fn(), schedule=vi.fn();
  const tx={serviceAdvance:{findFirst:vi.fn().mockResolvedValue({status:'PENDING',recordedBy:'maker'}),update}};
  await expect(decideAdvance(tx as never,{schedule} as never,{tenantId:'tenant',id:'order',status:'CANCELLED'} as never,
    'checker','deposit',{decision:'VERIFIED',reason:'Bank entry reviewed'})).rejects.toThrow(/inactive order/);
  expect(update).not.toHaveBeenCalled();
  expect(schedule).not.toHaveBeenCalled();
});

it('only retains independently verified funds covered by the revised order', async ()=>{
  const row = {status:'VERIFIED',verifiedBy:'checker',recordedBy:'operator',amount:'3.001',currency:'KWD'};
  const tx = {serviceAdvance:{findMany:vi.fn().mockResolvedValue([row])}} as never;
  const check = (total:string)=>requireCoveredAdvances(tx,'tenant','order','KWD',total);
  await expect(check('3.001')).resolves.toBeUndefined();
  await expect(check('3.000')).rejects.toThrow(/balance/);
  row.status='REFUND_PENDING';
  await expect(check('4.000')).rejects.toThrow(/balance/);
});
