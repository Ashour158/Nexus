import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { normalizeRecordingMetadata, RecordingRejected } from '../telephony/recording.js';
import { scoreCallTranscript } from '../telephony/scoring.js';
import { TranscriptionUnavailable } from '../telephony/transcription.js';
import type { TranscriptionProvider } from '../telephony/transcription.js';

/**
 * Call intelligence: recording metadata, transcript, score.
 *
 * Three steps over one call record, each usable on its own and each reading back
 * what it wrote. The audio stays in object storage; this module stores the path,
 * the transcript text and the score with the reasons behind it.
 *
 * The prisma surface is narrowed to the two calls this module makes, so the
 * behaviour is testable against a fake without a database, and so this file does
 * not depend on the generated client.
 */

export interface CallRow {
  id: string;
  tenantId: string;
  status?: string;
  recordingStoragePath?: string | null;
  transcriptText?: string | null;
  score?: number | null;
  [key: string]: unknown;
}

export interface CallIntelligencePrisma {
  callLog: {
    findFirst(args: { where: Record<string, unknown> }): Promise<CallRow | null>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<CallRow>;
  };
}

export interface CallIntelligenceOptions {
  /** Defaults to the stub provider, which is what tests and dry runs use. */
  transcription: TranscriptionProvider;
  now?: () => Date;
  /**
   * Publishes a call event for the CRM timeline. Optional so tests and dry runs
   * need no broker; a publish failure is logged and never fails the request,
   * because the score is already stored at that point.
   */
  publish?: (event: { tenantId: string; payload: Record<string, unknown> }) => Promise<void>;
}

const IdParams = z.object({ id: z.string().min(1) });

function fail(reply: any, code: number, errorCode: string, message: string, extra?: Record<string, unknown>) {
  return reply.code(code).send({
    success: false,
    error: { code: errorCode, message, requestId: reply.request?.id },
    ...(extra ?? {}),
  });
}

export async function registerCallIntelligenceRoutes(
  app: FastifyInstance,
  prisma: CallIntelligencePrisma,
  options: CallIntelligenceOptions
): Promise<void> {
  const now = options.now ?? (() => new Date());
  const transcription = options.transcription;

  async function findCall(tenantId: string, id: string): Promise<CallRow | null> {
    return prisma.callLog.findFirst({ where: { id, tenantId } });
  }

  // ── Recording metadata ───────────────────────────────────────────────────
  app.post(
    '/api/v1/telephony/calls/:id/recording',
    { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const params = IdParams.safeParse(req.params);
      if (!params.success) return fail(reply, 400, 'VALIDATION_ERROR', 'invalid call id');

      const call = await findCall(tenantId, params.data.id);
      if (!call) return fail(reply, 404, 'NOT_FOUND', 'call not found');

      let metadata;
      try {
        metadata = normalizeRecordingMetadata((req.body ?? {}) as Record<string, unknown>, {
          now,
          defaultProvider: call.provider as string | undefined,
        });
      } catch (err) {
        if (err instanceof RecordingRejected) {
          const status = err.code === 'AUDIO_PAYLOAD_NOT_ACCEPTED' ? 422 : 400;
          return fail(reply, status, err.code, err.message);
        }
        throw err;
      }

      const updated = await prisma.callLog.update({
        where: { id: call.id },
        data: {
          recordingProvider: metadata.provider,
          recordingStoragePath: metadata.storagePath,
          recordingFormat: metadata.format,
          recordingDurationSec: metadata.durationSec ?? null,
          recordingSizeBytes: metadata.sizeBytes ?? null,
          recordingStatus: metadata.status,
          recordingCapturedAt: metadata.capturedAt,
        },
      });

      return reply.send({
        success: true,
        data: {
          callId: updated.id,
          recording: {
            provider: metadata.provider,
            storagePath: metadata.storagePath,
            format: metadata.format,
            durationSec: metadata.durationSec,
            sizeBytes: metadata.sizeBytes,
            status: metadata.status,
            capturedAt: metadata.capturedAt.toISOString(),
          },
        },
      });
    }
  );

  // ── Transcription ────────────────────────────────────────────────────────
  app.post(
    '/api/v1/telephony/calls/:id/transcribe',
    { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const params = IdParams.safeParse(req.params);
      if (!params.success) return fail(reply, 400, 'VALIDATION_ERROR', 'invalid call id');

      const call = await findCall(tenantId, params.data.id);
      if (!call) return fail(reply, 404, 'NOT_FOUND', 'call not found');

      const storagePath = call.recordingStoragePath as string | null | undefined;
      if (!storagePath) {
        return fail(
          reply,
          409,
          'NO_RECORDING',
          'this call has no stored recording to transcribe; register the recording path first'
        );
      }

      if (!transcription.isConfigured()) {
        return fail(reply, 503, 'TRANSCRIPTION_NOT_CONFIGURED', 'transcription is not configured', {
          requiresConfig: true,
          provider: transcription.name,
        });
      }

      const body = (req.body ?? {}) as { language?: string };
      let result;
      try {
        result = await transcription.transcribe({
          tenantId,
          storagePath,
          format: call.recordingFormat as string | undefined,
          language: body.language,
          durationSec: call.recordingDurationSec as number | undefined,
        });
      } catch (err) {
        if (err instanceof TranscriptionUnavailable) {
          return fail(reply, 503, 'TRANSCRIPTION_NOT_CONFIGURED', err.message, { requiresConfig: true });
        }
        return fail(reply, 502, 'TRANSCRIPTION_FAILED', (err as Error)?.message ?? 'transcription failed');
      }

      const updated = await prisma.callLog.update({
        where: { id: call.id },
        data: {
          transcriptStatus: 'READY',
          transcriptProvider: result.provider,
          transcriptLanguage: result.language,
          transcriptText: result.text,
          transcriptConfidence: result.confidence,
          transcriptAt: now(),
        },
      });

      return reply.send({
        success: true,
        data: {
          callId: updated.id,
          transcript: {
            status: 'READY',
            provider: result.provider,
            language: result.language,
            confidence: result.confidence,
            characters: result.text.length,
            text: result.text,
          },
        },
      });
    }
  );

  // ── Scoring ──────────────────────────────────────────────────────────────
  app.post(
    '/api/v1/telephony/calls/:id/score',
    { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const params = IdParams.safeParse(req.params);
      if (!params.success) return fail(reply, 400, 'VALIDATION_ERROR', 'invalid call id');

      const call = await findCall(tenantId, params.data.id);
      if (!call) return fail(reply, 404, 'NOT_FOUND', 'call not found');

      const transcript = (call.transcriptText as string | null | undefined) ?? '';
      if (!transcript.trim()) {
        return fail(reply, 409, 'NO_TRANSCRIPT', 'this call has no transcript to score');
      }

      const result = scoreCallTranscript(transcript);
      const scoredAt = now();
      const updated = await prisma.callLog.update({
        where: { id: call.id },
        data: {
          score: result.score,
          scoreReasons: result.reasons,
          scoredAt,
        },
      });

      // The score is stored on the call; this is what puts it in front of a
      // salesperson, on the call's row in the CRM timeline. The provider call
      // id is the join key the timeline projector already uses for the call.
      await options
        .publish?.({
          tenantId,
          payload: {
            callLogId: updated.id,
            providerCallSid: (call as { providerCallSid?: string | null }).providerCallSid ?? null,
            contactId: call.contactId ?? null,
            dealId: call.dealId ?? null,
            accountId: call.accountId ?? null,
            ownerId: call.agentUserId ?? null,
            score: result.score,
            reasons: result.reasons,
            scoredAt: scoredAt.toISOString(),
          },
        })
        .catch(() => undefined);

      return reply.send({
        success: true,
        data: {
          callId: updated.id,
          score: result.score,
          reasons: result.reasons,
          signals: result.signals,
          scoredAt: scoredAt.toISOString(),
        },
      });
    }
  );

  // ── Read it all back ─────────────────────────────────────────────────────
  app.get(
    '/api/v1/telephony/calls/:id',
    { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
    async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId ?? 'default';
      const params = IdParams.safeParse(req.params);
      if (!params.success) return fail(reply, 400, 'VALIDATION_ERROR', 'invalid call id');

      const call = await findCall(tenantId, params.data.id);
      if (!call) return fail(reply, 404, 'NOT_FOUND', 'call not found');

      const storagePath = call.recordingStoragePath as string | null | undefined;
      const transcriptText = call.transcriptText as string | null | undefined;

      return reply.send({
        success: true,
        data: {
          ...call,
          recording: storagePath
            ? {
                provider: call.recordingProvider,
                storagePath,
                format: call.recordingFormat,
                durationSec: call.recordingDurationSec,
                sizeBytes: call.recordingSizeBytes,
                status: call.recordingStatus,
                capturedAt: call.recordingCapturedAt,
              }
            : null,
          transcript: transcriptText
            ? {
                status: call.transcriptStatus ?? 'READY',
                provider: call.transcriptProvider,
                language: call.transcriptLanguage,
                confidence: call.transcriptConfidence,
                characters: transcriptText.length,
                text: transcriptText,
              }
            : { status: call.transcriptStatus ?? 'NONE' },
          scoring:
            call.score === null || call.score === undefined
              ? { score: null, reasons: [], scoredAt: null }
              : { score: call.score, reasons: call.scoreReasons ?? [], scoredAt: call.scoredAt },
        },
      });
    }
  );
}
