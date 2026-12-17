import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerCallIntelligenceRoutes } from '../call-intelligence.routes.js';
import type { CallIntelligencePrisma, CallRow } from '../call-intelligence.routes.js';
import { StubTranscriptionProvider } from '../../telephony/transcription.js';
import { UnconfiguredTranscriptionProvider } from '../../telephony/transcription.js';

/**
 * Recording metadata, transcript and score, driven over HTTP against a fake
 * CallLog. Each test writes through a route and reads the result back through
 * another one, which is the only way to know the value was stored and not just
 * echoed.
 */

const TENANT = 'tenant_calls';
const NOW = () => new Date('2026-12-10T09:00:00Z');

function baseCall(overrides: Partial<CallRow> = {}): CallRow {
  return {
    id: 'call_1',
    tenantId: TENANT,
    provider: 'twilio',
    providerCallSid: 'CA123',
    direction: 'OUTBOUND',
    fromNumber: '+201000000000',
    toNumber: '+201001112222',
    agentUserId: 'agent_1',
    status: 'COMPLETED',
    outcome: 'CONNECTED',
    durationSec: 61,
    recordingStoragePath: null,
    transcriptText: null,
    score: null,
    scoreReasons: null,
    ...overrides,
  };
}

function fakePrisma(initial: CallRow) {
  let row: CallRow = { ...initial };
  const prisma: CallIntelligencePrisma & { current: () => CallRow } = {
    callLog: {
      async findFirst({ where }) {
        if (where.id !== row.id || where.tenantId !== row.tenantId) return null;
        return { ...row };
      },
      async update({ where, data }) {
        if (where.id !== row.id) throw new Error('unknown call ' + where.id);
        row = { ...row, ...(data as Partial<CallRow>) };
        return { ...row };
      },
    },
    current: () => ({ ...row }),
  };
  return prisma;
}

async function appWith(
  prisma: CallIntelligencePrisma,
  options: {
    transcription?: StubTranscriptionProvider | UnconfiguredTranscriptionProvider;
    publish?: (event: { tenantId: string; payload: Record<string, unknown> }) => Promise<void>;
  } = {}
) {
  const app = Fastify();
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: unknown }).user = {
      sub: 'agent_1',
      tenantId: TENANT,
      permissions: [PERMISSIONS.ACTIVITIES.CREATE, PERMISSIONS.ACTIVITIES.READ],
    };
  });
  await registerCallIntelligenceRoutes(app, prisma, {
    transcription: options.transcription ?? new StubTranscriptionProvider(),
    now: NOW,
    publish: options.publish,
  });
  return app;
}

describe('POST /telephony/calls/:id/recording', () => {
  it('stores the path and the shape of the recording, not the audio', async () => {
    const prisma = fakePrisma(baseCall());
    const app = await appWith(prisma);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/recording',
      payload: {
        storagePath: 'recordings/tenant_calls/CA123.mp3',
        format: 'mp3',
        durationSec: 61,
        sizeBytes: 488000,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.recording.storagePath).toBe('recordings/tenant_calls/CA123.mp3');
    expect(res.json().data.recording.status).toBe('STORED');
    expect(prisma.current().recordingStoragePath).toBe('recordings/tenant_calls/CA123.mp3');
    expect(prisma.current().recordingSizeBytes).toBe(488000);
    // Nothing resembling audio bytes was written to the row.
    expect(JSON.stringify(prisma.current())).not.toMatch(/base64|"audio"/);
    await app.close();
  });

  it('refuses a request that carries the audio', async () => {
    const prisma = fakePrisma(baseCall());
    const app = await appWith(prisma);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/recording',
      payload: { storagePath: 'recordings/a.mp3', audioBase64: 'R0lGODlhAQABAAAAACw=' },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('AUDIO_PAYLOAD_NOT_ACCEPTED');
    expect(prisma.current().recordingStoragePath).toBeNull();
    await app.close();
  });

  it('404s for a call in another tenant', async () => {
    const prisma = fakePrisma(baseCall({ tenantId: 'someone_else' }));
    const app = await appWith(prisma);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/recording',
      payload: { storagePath: 'recordings/a.mp3' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('transcript and score', () => {
  it('refuses to transcribe a call with no recording', async () => {
    const app = await appWith(fakePrisma(baseCall()));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/transcribe',
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_RECORDING');
    await app.close();
  });

  it('answers 503 and asks for configuration when the provider is not configured', async () => {
    const prisma = fakePrisma(baseCall({ recordingStoragePath: 'recordings/a.mp3' }));
    const app = await appWith(prisma, {
      transcription: new UnconfiguredTranscriptionProvider('deepgram'),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/transcribe',
      payload: {},
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().requiresConfig).toBe(true);
    expect(prisma.current().transcriptText).toBeNull();
    await app.close();
  });

  it('refuses to score a call with no transcript', async () => {
    const app = await appWith(fakePrisma(baseCall()));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/score',
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_TRANSCRIPT');
    await app.close();
  });

  it('turns a stored recording into a stored score with its reasons', async () => {
    const prisma = fakePrisma(
      baseCall({ recordingStoragePath: 'recordings/tenant_calls/CA123.mp3' })
    );
    const app = await appWith(prisma);

    const transcribed = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/transcribe',
      payload: {},
    });
    expect(transcribed.statusCode).toBe(200);
    expect(transcribed.json().data.transcript.status).toBe('READY');
    expect(prisma.current().transcriptText).toBeTruthy();

    const scored = await app.inject({
      method: 'POST',
      url: '/api/v1/telephony/calls/call_1/score',
      payload: {},
    });
    expect(scored.statusCode).toBe(200);
    const body = scored.json().data;
    expect(typeof body.score).toBe('number');
    expect(body.score).toBeGreaterThan(0);
    expect(Array.isArray(body.reasons)).toBe(true);
    expect(body.reasons.length).toBeGreaterThan(0);

    // Read it back through a different route: the score and reasons are on the
    // call row, not just in the response that produced them.
    const read = await app.inject({ method: 'GET', url: '/api/v1/telephony/calls/call_1' });
    expect(read.statusCode).toBe(200);
    const call = read.json().data;
    expect(call.recording.storagePath).toBe('recordings/tenant_calls/CA123.mp3');
    expect(call.transcript.status).toBe('READY');
    expect(call.transcript.text.length).toBeGreaterThan(20);
    expect(call.scoring.score).toBe(body.score);
    expect(call.scoring.reasons.map((r: { code: string }) => r.code)).toEqual(
      body.reasons.map((r: { code: string }) => r.code)
    );
    expect(prisma.current().scoredAt).toEqual(NOW());
    await app.close();
  });

  it('reports a call with nothing recorded as empty rather than failing', async () => {
    const app = await appWith(fakePrisma(baseCall()));
    const res = await app.inject({ method: 'GET', url: '/api/v1/telephony/calls/call_1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.recording).toBeNull();
    expect(res.json().data.transcript.status).toBe('NONE');
    expect(res.json().data.scoring.score).toBeNull();
    await app.close();
  });
});


/**
 * The score has to leave this service.
 *
 * Storing it on the call log is not the same as a salesperson seeing it: the CRM
 * timeline is what anyone actually looks at. The event carries the score, the
 * reasons and the provider call id the timeline row is already keyed by.
 */
describe('the score reaches the timeline', () => {
  const TRANSCRIPT =
    'Hello, thank you for taking my call. What is your timeline? Next step: I will send you a proposal tomorrow.';

  it('publishes call.scored with the score, the reasons and the join key', async () => {
    const prisma = fakePrisma(baseCall({ transcriptText: TRANSCRIPT }));
    const published: Array<{ tenantId: string; payload: Record<string, unknown> }> = [];
    const app = await appWith(prisma, {
      publish: async (event) => {
        published.push(event);
      },
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/telephony/calls/call_1/score' });
    expect(res.statusCode).toBe(200);
    expect(published).toHaveLength(1);

    const event = published[0];
    expect(event.tenantId).toBe(TENANT);
    expect(event.payload.callLogId).toBe('call_1');
    expect(event.payload.providerCallSid).toBe('CA123');
    expect(event.payload.score).toBe(res.json().data.score);
    expect(Array.isArray(event.payload.reasons)).toBe(true);
    expect((event.payload.reasons as unknown[]).length).toBeGreaterThan(0);
    expect(event.payload.scoredAt).toBe('2026-12-10T09:00:00.000Z');
    await app.close();
  });

  it('keeps the stored score when the publish fails', async () => {
    const prisma = fakePrisma(baseCall({ transcriptText: TRANSCRIPT }));
    const app = await appWith(prisma, {
      publish: async () => {
        throw new Error('broker down');
      },
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/telephony/calls/call_1/score' });
    expect(res.statusCode).toBe(200);
    expect(prisma.current().score).not.toBeNull();
    await app.close();
  });
});
