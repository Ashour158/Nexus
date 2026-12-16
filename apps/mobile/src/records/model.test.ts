import { describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api';
import { blocked, decide, approvalDetails, approvalValue } from './approvals';
import { approvalKind, loadPage, money, record, recordPath, target, whatsapp, type Row } from './model';

function fixture(result: unknown) {
  const get = vi.fn(async (_url: string) => result);
  const post = vi.fn(async (_url: string, _data: unknown) => result);
  return { api: { get, post } as ApiClient, get, post };
}

const request = {
  id: 'request-1', module: 'quote.discount_request', recordId: 'discount', tenantId: 'tenant',
  status: 'PENDING', requestedBy: 'rep', updatedAt: '2026-10-07T10:10:10Z',
  data: { quoteNumber: 'Q-01', currentDiscountPercent: 0, requestedDiscountPercent: 12, requestedDiscountAmount: '125.75', currency: 'SAR' },
  steps: [{ id: 'step-1', status: 'PENDING', order: 0, approverId: 'reviewer' }],
};
const ok = (data: unknown) => ({ success: true, data });

describe('field records', () => {
  it.each(['deals', 'contacts', 'accounts'] as const)('searches %s through the paged CRM API', async section => {
    const item = { id: 'row', name: 'A / B' };
    const { api, get } = fixture(ok({ page: 1, limit: 40, total: 41, data: [item] }));
    expect(await loadPage(api, section, 'A / B', 1, () => true)).toEqual({ rows: [item], next: 2 });
    expect(get).toHaveBeenCalledWith('/api/v1/' + section + '?limit=40&page=1&search=A%20%2F%20B');
    expect(recordPath(section, item.id)).toBe('/api/v1/' + section + '/row');
  });

  it('searches subsequent task rows, filtering deleted and unrelated activities', async () => {
    const match = { id: 'task-2', type: 'TASK', subject: 'Call the site manager' };
    const { api, get } = fixture(ok({ page: 2, total: 43, limit: 40, rows: [
      match, { ...match, id: 'old', deletedAt: 'yesterday' }, { ...match, id: 'call', type: 'CALL' },
    ] }));
    get.mockResolvedValueOnce(ok({ page: 1, total: 43, limit: 40, rows: [{ id: 'first', type: 'TASK', subject: 'Email' }] }));
    expect(await loadPage(api, 'tasks', 'SITE', 1, () => true)).toEqual({ rows: [match], next: null });
    expect(get).toHaveBeenLastCalledWith('/api/v1/tasks?limit=40&page=2');
  });

  it('keeps a continuation for sparse searches and stops reading superseded searches', async () => {
    const { api, get } = fixture(null);
    for (let page = 1; page <= 5; page++) get.mockResolvedValueOnce(ok({ page, total: 220, limit: 40, rows: [] }));
    expect(await loadPage(api, 'tasks', 'search', 1, () => true)).toEqual({ rows: [], next: 6 });
    await loadPage(api, 'tasks', 'search', 6, () => false);
    expect(get).toHaveBeenCalledTimes(5);
  });

  it('rejects mismatched IDs, malformed envelopes and non-record paths', async () => {
    expect(() => record(ok({ id: 'different' }), 'expected')).toThrow();
    expect(() => recordPath('deals', '../other')).toThrow();
    const { api } = fixture({ success: false, data: { rows: [] } });
    await expect(loadPage(api, 'tasks', '', 1, () => true)).rejects.toThrow();
  });

  it('passes the original record timestamp and display name to offline capture', () => {
    const contact = { id: 'id', firstName: 'Nadia', lastName: 'Salim', updatedAt: '2026-10-01T10:00:00Z' };
    expect(target('contacts', contact)).toEqual({
      entity: 'contact', entityId: 'id', label: 'Nadia Salim', baseUpdatedAt: contact.updatedAt,
    });
    expect(target('tasks', contact)).toBeNull();
  });

  it('keeps exact server decimals and formats no speculative exchange conversion', () => {
    expect(money('9007199254740993.050', 'EGP')).toBe('EGP 9,007,199,254,740,993.050');
    expect(money('0', 'SAR')).toBe('SAR 0');
    expect(money(null, 'SAR')).toBe('');
  });

  it('uses only an international phone without extra text or identifiers', () => {
    expect(whatsapp({ mobile: '+971 (50) 123-4567', phone: '+201000000001' })).toBe('https://wa.me/971501234567');
    expect(whatsapp({ phone: '00 20 100 000 0001' })).toBe('https://wa.me/201000000001');
    expect(whatsapp({ phone: '+201000000001', doNotCall: true })).toBeNull();
    expect(whatsapp({ phone: '+201000000001?text=test' })).toBeNull();
    expect(whatsapp({ phone: '01000000001' })).toBeNull();
  });
});

describe('approval inbox', () => {
  it('recognizes the actual discount, credit, and quote modules in the assigned queue', async () => {
    const credit = { ...request, id: 'hold', module: 'finance.credit_hold', data: { exposureSnapshot: {
      currency: 'EGP', requestedAmount: '150', projectedExposure: '1200.25', creditLimit: '1000',
    } } };
    const quote = { ...request, id: 'q', module: 'quote' };
    const { api, get } = fixture(ok({ page: 1, total: 4, limit: 40, data: [
      request, credit, quote, { ...request, id: 'misc', module: 'leave' },
    ] }));
    const result = await loadPage(api, 'approvals', '', 1, () => true);
    expect(get).toHaveBeenCalledWith('/api/v1/approval/requests/mine?limit=40&page=1');
    expect(result.rows.map(approvalKind)).toEqual(['Discount', 'Credit', 'Quote']);
    expect(approvalValue(credit)).toBe('EGP 150');
    expect(approvalDetails(credit)).toContainEqual(['Projected exposure', 'EGP 1,200.25']);
    expect(approvalDetails(request)).toContainEqual(['Current discount', '0%']);
  });

  it('disables self decisions, misassigned and future steps', () => {
    expect(blocked(request, 'reviewer')).toBeNull();
    expect(blocked(request, 'rep')).toContain('own');
    expect(blocked(request, 'another')).toContain('assigned');
    expect(blocked({ ...request, steps: [
      { ...request.steps[0], approverId: 'other' }, { ...request.steps[0], order: 1 },
    ] }, 'reviewer')).toContain('earlier');
  });

  it('requires a reject reason and never posts a stale decision', async () => {
    const { api, post } = fixture(ok({ ...request, updatedAt: '2026-11-04T10:00:00Z' }));
    await expect(decide(api, request, 'reviewer', 'reject', '   ')).rejects.toThrow(/reason/);
    await expect(decide(api, request, 'reviewer', 'approve', '')).rejects.toThrow(/updated/);
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject'] as const)('checks the individual %s vote before reporting the result', async action => {
    const { api, post } = fixture(ok(request));
    const status = action === 'approve' ? 'APPROVED' : 'REJECTED';
    const result: Row = { ...request, status, steps: [{ ...request.steps[0], status }] };
    post.mockResolvedValueOnce(ok(result));
    expect(await decide(api, request, 'reviewer', action, '  Reviewed  ')).toContain(status.toLowerCase());
    expect(post).toHaveBeenCalledWith('/api/v1/approval/requests/request-1/' + action, { comment: 'Reviewed' });
  });

  it('does not report a final approval while quorum is pending', async () => {
    const { api, post } = fixture(ok(request));
    post.mockResolvedValueOnce(ok({ ...request, steps: [{ ...request.steps[0], status: 'APPROVED' }] }));
    expect(await decide(api, request, 'reviewer', 'approve', '')).toContain('pending');
    expect(post).toHaveBeenCalledWith('/api/v1/approval/requests/request-1/approve', {});
  });

  it('does not retry a timeout automatically or trust an unconfirmed step', async () => {
    const { api, post } = fixture(ok(request));
    post.mockRejectedValueOnce(new Error('Network timeout'));
    await expect(decide(api, request, 'reviewer', 'approve', '')).rejects.toThrow(/timeout/);
    expect(post).toHaveBeenCalledTimes(1);
    await expect(decide(api, request, 'reviewer', 'approve', '')).rejects.toThrow(/confirmed/);
  });
});
