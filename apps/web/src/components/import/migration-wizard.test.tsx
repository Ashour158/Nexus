import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { MigrationWizard } from './migration-wizard';

const progress = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-onboarding', () => ({ useUpdateOnboarding: () => ({ mutate: progress }) }));
vi.mock('@/lib/api-client', () => ({ apiClients: { accounts: { get: vi.fn() } } }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function click(name: string) {
  const button = await screen.findByRole('button', { name });
  await act(async () => { fireEvent.click(button); });
}
async function upload(csv: string) {
  render(<QueryClientProvider client={new QueryClient()}><MigrationWizard /></QueryClientProvider>);
  await click('Deals');
  await click('Next: Upload File');
  expect(screen.getByRole('button', { name: 'B2B SaaS' })).toBeInTheDocument();
  const file = Object.assign(new File([csv], 'sales.csv'), { arrayBuffer: async () => new TextEncoder().encode(csv).buffer });
  await act(async () => { fireEvent.change(screen.getByLabelText('Choose CSV'), { target: { files: [file] } }); });
}

it('checks duplicates before writing deals and offers recovery only for submitted rejects', async () => {
  const network = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { totalRows: 3, duplicates: [{ row: 3, originalRow: 2, reason: 'Same deal' }] } }))
    .mockResolvedValueOnce(Response.json({ jobId: 'j' }))
    .mockResolvedValueOnce(Response.json({ data: { status: 'COMPLETED', imported: 1, failed: 1, totalRows: 2,
      errors: [{ row: 3, error: 'Invalid amount' }] } }));
  vi.stubGlobal('fetch', network);
  await upload('Opportunity Name,accountId,amount,currency\r\nA,c1,1,USD\r\nA,c1,1,USD\r\nB,c1,bad,USD');
  await click('Preview Import');
  expect(await screen.findByText('1 possible duplicates')).toBeInTheDocument();
  expect(network).toHaveBeenCalledTimes(1);
  expect(network.mock.calls[0]?.[1].body.get('preview')).toBe('true');
  expect(screen.getByRole('checkbox', { name: 'Skip flagged rows' })).toBeChecked();
  expect(screen.getByText(/2 of 3 selected/)).toBeInTheDocument();
  await click('Start Import');
  expect(await screen.findByText('Partially imported')).toBeInTheDocument();
  const body: FormData = network.mock.calls[1]?.[1].body;
  expect(body.get('entityType')).toBe('deals');
  expect(body.has('preview')).toBe(false);
  expect(JSON.parse(String(body.get('mapping')))['Opportunity Name']).toBe('name');
  expect(screen.getByRole('button', { name: 'Download rejected rows' })).toBeInTheDocument();
  expect(progress).not.toHaveBeenCalled();
  await click('Upload corrected CSV');
  expect(screen.getByLabelText('Choose CSV')).toBeInTheDocument();
});

it('blocks malformed quoted CSV before any API call', async () => {
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  await upload('name,accountId\r\n"x"y,c1');
  expect(await screen.findByRole('alert')).toHaveTextContent('closing quote');
  expect(network).not.toHaveBeenCalled();
});

it('keeps invalid rows out of the job and downloads preview and CRM failures by original row', async () => {
  const network = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: { totalRows: 4, duplicates: [{ row: 2, reason: 'Same deal' }],
      invalid: [{ row: 4, error: 'Invalid amount' }] } }))
    .mockResolvedValueOnce(Response.json({ jobId: 'j' }))
    .mockResolvedValueOnce(Response.json({ data: { status: 'COMPLETED', imported: 1, failed: 1, totalRows: 2,
      errors: [{ row: 3, error: 'Account unavailable' }] } }));
  vi.stubGlobal('fetch', network);
  const downloads = vi.fn().mockReturnValue('blob:test');
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  vi.stubGlobal('URL', { createObjectURL: downloads, revokeObjectURL: vi.fn() });
  const text = async (file: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
  try {
    await upload('name,accountId,amount,currency\nRepeat,c1,1,USD\nValid,c1,2,USD\nBad,c1,x,USD\nMissing,c2,4,USD');
    await click('Preview Import');
    expect(screen.getByText(/2 of 4 selected/)).toBeInTheDocument();
    await click('Start Import');
    expect(await screen.findByText('Partially imported')).toBeInTheDocument();
    expect(await text(network.mock.calls[1][1].body.get('file'))).not.toMatch(/Repeat|Bad/);
    expect(screen.getByText(/1 of 3 deals imported · 2 failed/)).toBeInTheDocument();
    await click('Download rejected rows');
    const report = await text(downloads.mock.calls[0][0]);
    expect(report).toContain('"Bad","c1","x","USD","4","Invalid amount"');
    expect(report).toContain('"Missing","c2","4","USD","5","Account unavailable"');
    expect(report).not.toMatch(/Repeat|Valid/);
    expect(progress).not.toHaveBeenCalled();
  } finally {
    anchor.mockRestore();
  }
});

it('opts into changed external IDs, forwards their preview revision and reviews the restore receipt',async () => {
  const review={keyHash:'a'.repeat(64),updatedAt:'2026-12-01T00:00:00.000Z',fields:['name']};
  const network=vi.fn()
    .mockResolvedValueOnce(Response.json({data:{totalRows:1,duplicates:[{row:2,reason:'Changed'}],changes:[{row:2,review}]}}))
    .mockResolvedValueOnce(Response.json({jobId:'job'}))
    .mockResolvedValueOnce(Response.json({data:{status:'COMPLETED',imported:1,failed:0,totalRows:1,errors:[]}}))
    .mockResolvedValueOnce(Response.json({data:[{row:2,fields:['name'],state:'APPLIED'}]}))
    .mockResolvedValueOnce(Response.json({data:[{row:2,fields:['name'],state:'REVERSED'}]}));
  vi.stubGlobal('fetch',network);
  vi.stubGlobal('confirm',()=>true);
  await upload('Opportunity Name,accountId,amount,currency,externalId\r\nRenamed,c1,10,USD,old-1');
  await click('Preview Import');
  expect(screen.getByRole('button',{name:'Start Import'})).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox',{name:'Apply 1 external ID updates'}));
  await click('Start Import');
  expect(JSON.parse(network.mock.calls[1][1].body.get('reviews'))).toEqual([review]);
  await click('View update receipt');
  expect(await screen.findByText(/APPLIED/)).toBeInTheDocument();
  await click('Undo updates');
  expect(await screen.findByText(/REVERSED/)).toBeInTheDocument();
  expect(network.mock.calls[4][1].method).toBe('POST');
});
