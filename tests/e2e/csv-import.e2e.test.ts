/**
 * End-to-end: a user imports their existing contacts and accounts from CSV.
 *
 * This is the launch-critical path: a customer signs up, exports their data
 * from the system they are leaving, and expects the records to land in Nexus.
 * The assertions below are about records existing, not about which function
 * was called: the import must reach COMPLETED, count every row, isolate the
 * bad rows with a row number, and publish exactly one well-formed
 * `contact.created` / `account.created` event per good row so downstream
 * services persist them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createImportHarness, csvToBase64, type ImportHarness } from './helpers/import-harness.js';

const CONTACTS_CSV = [
  'First Name,Last Name,Email,Phone',
  'Ada,Lovelace,ada@example.com,+1 555 0100',
  'Grace,Hopper,grace@example.com,+1 555 0101',
  'Bad,Row,not-an-email,+1 555 0102',
].join('\n');

const ACCOUNTS_CSV = [
  'Company,Website,Industry',
  'Analytical Engines,https://analytical.example,Manufacturing',
  'Compilers Inc,https://compilers.example,Software',
].join('\n');

async function waitForJob(
  harness: ImportHarness,
  jobId: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = harness.jobs.get(jobId);
    if (row && (row.status === 'COMPLETED' || row.status === 'FAILED')) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`import job ${jobId} did not settle within ${timeoutMs}ms`);
}

describe('e2e: CSV import creates records', () => {
  let harness: ImportHarness;

  beforeEach(async () => {
    harness = await createImportHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('imports contacts, reports the bad row, and publishes one create event per good row', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/contacts',
      payload: {
        fileName: 'contacts.csv',
        csvBase64: csvToBase64(CONTACTS_CSV),
        fieldMap: {
          'First Name': 'firstName',
          'Last Name': 'lastName',
          Email: 'email',
          Phone: 'phone',
        },
      },
    });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    const jobId = body.data.id as string;
    expect(jobId).toBeTruthy();

    await waitForJob(harness, jobId);

    const job = harness.jobs.get(jobId)!;
    expect(job.status).toBe('COMPLETED');
    expect(job.totalRows).toBe(3);
    expect(job.imported).toBe(2);
    expect(job.failed).toBe(1);
    expect(job.errors).toHaveLength(1);
    // The error names the offending spreadsheet row (header is row 1).
    expect(job.errors![0].row).toBe(4);
    expect(job.completedAt).toBeInstanceOf(Date);

    // Two good rows, so exactly two create events, carrying the mapped fields.
    expect(harness.published).toHaveLength(2);
    for (const event of harness.published) {
      expect(event.message.type).toBe('contact.created');
      expect(event.message.tenantId).toBe('ten_e2e_import');
      expect(event.message.payload).toMatchObject({
        source: 'import',
        importJobId: jobId,
        createdBy: 'usr_e2e_admin',
      });
    }
    expect(harness.published.map((e) => e.message.payload.email)).toEqual([
      'ada@example.com',
      'grace@example.com',
    ]);
    expect(harness.published.map((e) => e.message.payload.lastName)).toEqual([
      'Lovelace',
      'Hopper',
    ]);
    expect(harness.published.every((e) => e.topic === 'nexus.crm.contacts')).toBe(true);
  });

  it('imports accounts using the CSV header names as fields', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/accounts',
      payload: {
        fileName: 'accounts.csv',
        csvBase64: csvToBase64(ACCOUNTS_CSV),
        fieldMap: { Company: 'name', Website: 'website', Industry: 'industry' },
      },
    });

    expect(res.statusCode).toBe(202);
    const jobId = JSON.parse(res.payload).data.id as string;
    await waitForJob(harness, jobId);

    const job = harness.jobs.get(jobId)!;
    expect(job.status).toBe('COMPLETED');
    expect(job.imported).toBe(2);
    expect(job.failed).toBe(0);

    expect(harness.published).toHaveLength(2);
    expect(harness.published.map((e) => e.message.payload.name)).toEqual([
      'Analytical Engines',
      'Compilers Inc',
    ]);
    expect(harness.published[0].message.payload.website).toBe('https://analytical.example');
  });

  it('the job is readable back through the API after the import finishes', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/import/accounts',
      payload: {
        fileName: 'accounts.csv',
        csvBase64: csvToBase64(ACCOUNTS_CSV),
        fieldMap: { Company: 'name', Website: 'website', Industry: 'industry' },
      },
    });
    const jobId = JSON.parse(created.payload).data.id as string;
    await waitForJob(harness, jobId);

    const fetched = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/import/jobs/${jobId}`,
    });
    expect(fetched.statusCode).toBe(200);
    const data = JSON.parse(fetched.payload).data;
    expect(data.id).toBe(jobId);
    expect(data.status).toBe('COMPLETED');
    expect(data.imported).toBe(2);
    expect(data.totalRows).toBe(2);
  });
});
