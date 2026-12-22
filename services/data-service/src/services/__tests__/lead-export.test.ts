import { afterEach, expect, it, vi } from 'vitest';
import { createExportService } from '../export.service.js';

afterEach(() => vi.unstubAllGlobals());

it('exports the same stable lead references and columns to CSV and workbook input', async () => {
  const data = [{id:'one'}, {id:'two', code:'LEGACY-2'}];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success:true, data:{ data, total:2, totalPages:1 } })));
  const service = createExportService({} as never);
  const csv = await service.exportCsv('tenant', 'leads', undefined, undefined, 'Bearer test');
  const workbook = await service.exportData('tenant', 'leads', undefined, undefined, 'json', 'Bearer test');
  const rows = JSON.parse(workbook.payload);
  expect(rows.map((row:{code:string}) => row.code)).toEqual(['LEAD-one','LEGACY-2']);
  expect(csv).toContain('LEAD-one');
  expect(csv).toContain('LEGACY-2');
  expect(csv.split(/\r?\n/)[0].replaceAll('"','').replace(/^\uFEFF/, '').split(',')).toEqual(Object.keys(rows[0]));
});
