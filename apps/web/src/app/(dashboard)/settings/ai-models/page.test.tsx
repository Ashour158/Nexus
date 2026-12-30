import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AiModelsPage from './page';

const access = vi.hoisted(() => ({ hasPermission: vi.fn((_key: string) => true), accessToken: 'test' }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: typeof access) => unknown) => select(access),
}));

afterEach(() => {
  access.hasPermission.mockImplementation(() => true);
  vi.unstubAllGlobals();
});

it('shows held-out metrics and keeps candidates distinct from active models for read-only viewers', async () => {
  access.hasPermission.mockImplementation(key => key === 'settings:read');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [
    { id: 'v1', kind: 'deal_win', version: 1, isActive: true },
    { id: 'v2', kind: 'deal_win', version: 2, isActive: false, metrics: {
      mode: 'candidate', holdout: 10, holdoutBrier: 0.21, baselineBrier: 0.25, holdoutPositiveRate: 0,
    } },
  ] })));
  render(<AiModelsPage />);
  await screen.findByText('Candidate');
  expect(screen.getByText('Brier 0.210 · Baseline 0.250')).toBeInTheDocument();
  expect(screen.getByText(/Only one outcome/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Retrain/ })).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith('/api/ai/models?outcomes=deals', expect.anything());
});

const outcomes = '/api/ai/models?outcomes=deals';
const observed = {
  since: '2026-09-01T00:00:00.000Z', asOf: '2026-11-30T00:00:00.000Z', reviewed: 2,
  excluded: { timing: 0, evidence: 0 },
  cohorts: [{ modelVersion: 1, sample: 2, wins: 1, predicted: 0.75, observed: 0.5, brier: 0.3125 }],
};

it('requires a second action before restoring the selected active version', async () => {
  const request = vi.fn(async (_url: string, options: RequestInit) => Response.json({
    success: true, data: _url === outcomes ? observed : options.method === 'POST' ? { restoredVersion: null } : [
      { id: 'active', kind: 'deal_win', isActive: true, metrics: {mode:'manual',previousActiveId:null} },
    ],
  }));
  vi.stubGlobal('fetch', request);
  render(<AiModelsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Roll back' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await screen.findByText('Deal model v1');
  expect(request).toHaveBeenCalledWith(outcomes, expect.objectContaining({
    cache: 'no-store', headers: { Authorization: 'Bearer test' },
  }));
  expect(request.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Roll back' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rollback' }));
  expect(request).toHaveBeenCalledWith('/api/ai/models/rollback', expect.objectContaining({body:'{"activeId":"active"}'}));
  await screen.findByRole('button', {name:'Roll back'});
});

it('uses the CRM training response and refreshes model versions', async () => {
  const request = vi.fn(async (_url: string, options: RequestInit) => Response.json({
    data: _url === outcomes ? observed : options.method === 'POST' ? { trained: true, activated: true, kind: 'deal_win', sampleSize: 40 } : [],
  }));
  vi.stubGlobal('fetch', request);
  render(<AiModelsPage />);
  await screen.findByText('No models trained yet.');
  fireEvent.click(screen.getByRole('button', { name: 'Retrain deal_win' }));
  await screen.findByText('Retrained the deal_win model.');
  await waitFor(() => expect(request.mock.calls.filter(([url]) => url === outcomes)).toHaveLength(2));
  expect(request.mock.calls.filter(([url]) => url === '/api/ai/models')).toHaveLength(2);
  expect(request.mock.calls.filter(([, options]) => options.method === 'POST').map(([url]) => url))
    .toEqual(['/api/ai/models/retrain']);
  await screen.findByText('Deal model v1');
});

it('distinguishes a completed fit from an activated model', async () => {
  const reason = 'The held-out records contain only one outcome.';
  vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => Response.json({
    data: _url === outcomes ? observed : options.method === 'POST' ? { trained: true, activated: false, kind: 'deal_win', reason } : [],
  })));
  render(<AiModelsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retrain deal_win' }));
  await screen.findByText('No change to the deal_win model.');
  expect(screen.getByText(reason)).toBeInTheDocument();
  expect(screen.queryByText('Retrained the deal_win model.')).toBeNull();
});

it('shows worsening probability error and withholds comparisons on incomplete windows', async () => {
  const baseline = observed.cohorts[0]!;
  const data = {
    ...observed, comparison: { days: 45, minimumSample: 20, split: '2026-10-16T13:20:00.000Z' },
    cohorts: [
      { ...baseline, drift: { status: 'measured', previousSample: 20, recentSample: 21,
        previous: { brier: 0.1 }, recent: { brier: 0.25 }, brierChange: 0.15, predictionChange: 0, winRateChange: -0.2 } },
      { ...baseline, modelVersion: 2, drift: { status: 'insufficient', previousSample: 5, recentSample: 1 } },
      { ...baseline, modelVersion: 3, drift: { status: 'limited', previousSample: 22, recentSample: 23 } },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({ data: url === outcomes ? data : [] })));
  render(<AiModelsPage />);
  expect(await screen.findByText(/Prediction error rose/)).toBeInTheDocument();
  expect(screen.getByText(/at least 20 deals/)).toHaveTextContent('2026-10-16 13:20 UTC');
  expect(screen.getByText(/Change in Brier/)).toHaveTextContent('Actual wins -20.0 pp');
  expect(screen.getByText(/More outcomes needed/)).toHaveTextContent('Earlier period 5');
  expect(screen.getByText(/Comparison withheld/)).toBeInTheDocument();
});

it('hides outcome results when deal permission is revoked', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({ data: url === outcomes ? observed : [] })));
  const view = render(<AiModelsPage />);
  await screen.findByText('Deal model v1');
  access.hasPermission.mockImplementation(key => key === 'settings:read');
  view.rerender(<AiModelsPage />);
  expect(screen.queryByText('Deal model v1')).toBeNull();
  expect(screen.queryByLabelText('Deal prediction results')).toBeNull();
});

it('explains verified coverage and overprediction in Arabic for accessible deals', async () => {
  const { NavigationLocale } = await import('@/components/layout/navigation-locale');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({data: url.includes('outcomes') ? {
    since:'2026-09-01', asOf:'2026-12-01', reviewed:10, excluded:{timing:1,evidence:1},
    cohorts:[{modelVersion:2, sample:8, wins:4, predicted:0.6, observed:0.5, brier:0.26}],
  } : []})));
  render(<NavigationLocale.Provider value="ar"><AiModelsPage /></NavigationLocale.Provider>);
  expect(await screen.findByText(/تغطية التوقعات الموثقة/)).toHaveTextContent('8 / 10 (80.0%)');
  expect(screen.getByText(/الفرق بين النسبة/)).toHaveTextContent('10.0');
  expect(screen.getByRole('heading', {name:'نماذج الذكاء الاصطناعي'})).toBeInTheDocument();
});
