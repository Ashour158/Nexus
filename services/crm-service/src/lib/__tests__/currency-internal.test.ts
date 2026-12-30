// A cross-currency amount must convert at the real rate.
//
// The rates fetch used to call finance-service's user routes with the mesh token
// as a Bearer. Those routes need a JWT, so every call was 401'd, the catch turned
// it into a 1:1 fallback, and every analytics figure denominated across currencies
// was the unconverted amount - wrong numbers that looked like data.
//
// Unpatched failure:
//   expected 1000 to be 875
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

let server: http.Server;
let baseUrl: string;
const seen: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} svc=${req.headers['x-service-token'] ?? 'none'} auth=${req.headers.authorization ?? 'none'}`);
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      // The user route refuses a service caller; the internal route serves it.
      if (req.headers['x-service-token'] !== 'mesh-secret') return send(401, { success: false });
      if (req.url === '/api/v1/internal/rates/currencies') {
        return send(200, { success: true, data: [{ code: 'USD', isBase: true }, { code: 'EUR', isBase: false }] });
      }
      if (req.url === '/api/v1/internal/rates/exchange-rates') {
        return send(200, {
          success: true,
          data: [
            { fromCurrency: 'EUR', toCurrency: 'USD', rate: '0.875', source: 'treasury', effectiveFrom: '2026-01-01T00:00:00.000Z' },
            { fromCurrency: 'EUR', toCurrency: 'USD', rate: '9', effectiveFrom: '2026-01-02', effectiveTo: 'invalid' },
            { fromCurrency: 'EUR', toCurrency: 'USD', rate: '8', effectiveFrom: '2099-01-01' },
          ],
        });
      }
      return send(404, { success: false });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe('rates come from the internal surface', () => {
  it('converts EUR into the USD base at the real rate, not 1:1', async () => {
    process.env.FINANCE_SERVICE_URL = baseUrl;
    process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
    const { RatesService } = await import('../currency.js');
    const rates = new RatesService();

    const converted = await rates.convertToBase('tenant-1', 1000, 'EUR');

    expect(converted.baseAmount).toBe(875);
    expect((await rates.snapshot('tenant-1')).evidence.EUR).toEqual({
      source: 'treasury', rate: '0.875', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null,
    });
    const missing = await rates.convertToBase('tenant-1', 900, 'JPY');
    expect(missing).toMatchObject({ resolved: false, baseCurrency: 'USD', baseAmount: 0 });
    expect(seen.some((line) => line.includes('/api/v1/internal/rates/currencies'))).toBe(true);
    expect(seen.every((line) => line.includes('svc=mesh-secret'))).toBe(true);
  });
});
