/**
 * CSAT (customer satisfaction) capture and reporting.
 *
 * The survey is created when a ticket reaches RESOLVED, in the same transaction
 * as the status change, so a resolved ticket can never exist without its survey
 * row. The row carries an unguessable token; the customer-facing page needs no
 * login, so the token is the whole credential:
 *
 *   POST /api/v1/csat/respond/:token   { score: 1..5, comment?: string }
 *
 * WHY THE RAW CLIENT
 * That endpoint is public, so there is no JWT and therefore no tenant in the
 * request context. A tenant-extended Prisma call would fail closed (by design).
 * The token is globally unique, so the lookup starts from the token on the raw
 * client and every subsequent statement is pinned to the tenant that the survey
 * row itself names. Nothing else in this module uses the raw client.
 *
 * WHAT "A REPORT" MEANS HERE
 * `summary()` returns the numbers a support lead actually asks for: how many
 * surveys went out, how many came back, the average score, the distribution, and
 * the same split by channel and by agent. It is one query per grouping over a
 * date range, so the screen that renders it is a thin layer.
 */

import { randomBytes } from 'node:crypto';
import type { TicketPrisma } from '../prisma.js';

export const CSAT_MIN_SCORE = 1;
export const CSAT_MAX_SCORE = 5;
const DEFAULT_TTL_DAYS = 14;
const MAX_COMMENT = 2000;

export interface SurveyInput {
  resolutionAssigneeId: string | null;
  ticketId: string;
  requesterEmail: string | null;
}

export interface SurveySummaryQuery {
  from?: Date;
  to?: Date;
}

export interface SurveySummary {
  period: { from: string | null; to: string | null };
  sent: number;
  responded: number;
  pending: number;
  expired: number;
  skipped: number;
  responseRate: number;
  averageScore: number | null;
  scoreDistribution: Record<string, number>;
  byChannel: Array<{ channel: string; sent: number; responded: number; averageScore: number | null }>;
  byAssignee: Array<{ assigneeId: string | null; responded: number; averageScore: number | null }>;
}

function ttlDays(): number {
  const raw = Number.parseInt(process.env.CSAT_TTL_DAYS ?? String(DEFAULT_TTL_DAYS), 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_DAYS;
}

/** 32 bytes of url-safe entropy: unguessable, and short enough for an email link. */
export function newSurveyToken(): string {
  return randomBytes(32).toString('base64url');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function createCsatService(prisma: TicketPrisma, pinClient: TicketPrisma = prisma) {
  return {
    /**
     * Create the survey for a ticket that just resolved. Runs inside the
     * caller's transaction so the ticket row and the survey commit together.
     * Returns null when a survey is already outstanding for the ticket (a
     * reopen/resolve cycle must not spam the customer).
     */
    async createSurveyForResolvedTicket(
      tx: TicketPrisma,
      tenantId: string,
      ticket: SurveyInput & { requesterContactId?: string | null }
    ) {
      // A requester may never open an expired link. Retire it here so it
      // cannot suppress the next eligible survey after a later resolution.
      const now = new Date();
      await tx.csatSurvey.updateMany({
        where: {tenantId, ticketId:ticket.ticketId, status:{in:['PENDING','SENT']}, expiresAt:{lte:now}},
        data: {status:'EXPIRED'},
      });
      const outstanding = await tx.csatSurvey.findFirst({
        where: {
          tenantId,
          ticketId: ticket.ticketId,
          status: { in: ['PENDING', 'SENT'] },
        },
      });
      if (outstanding) return null;

      const expiresAt = new Date(Date.now() + ttlDays() * 86_400_000);
      return tx.csatSurvey.create({
        data: {
          tenantId,
          ticketId: ticket.ticketId,
          token: newSurveyToken(),
          resolutionAssigneeId: ticket.resolutionAssigneeId,
          requesterEmail: ticket.requesterEmail ?? null,
          // Publishing ticket.csat.requested proves intent only. A response
          // also proves that the link reached the customer.
          status: 'PENDING',
          sentAt: null,
          expiresAt,
        },
      });
    },

    /** Survey state for one ticket, newest first. */
    async getSurveyForTicket(tenantId: string, ticketId: string) {
      const survey = await prisma.csatSurvey.findFirst({
        where: { tenantId, ticketId },
        orderBy: { createdAt: 'desc' },
      });
      if (survey && (survey.status === 'PENDING' || survey.status === 'SENT') && survey.expiresAt <= new Date()) {
        return {...survey, status:'EXPIRED' as const};
      }
      return survey;
    },

    /**
     * Record a customer's answer. Public path: keyed by token, pinned to the
     * tenant the survey belongs to. Throws typed errors the route maps to 4xx.
     */
    async respond(token: string, score: number, comment?: string | null) {
      if (!Number.isInteger(score) || score < CSAT_MIN_SCORE || score > CSAT_MAX_SCORE) {
        return { ok: false as const, code: 'INVALID_SCORE' as const };
      }
      if (comment && comment.length > MAX_COMMENT) {
        return { ok: false as const, code: 'COMMENT_TOO_LONG' as const };
      }

      // The public path has no tenant, so the tenant_isolation policy cannot
      // match. Bind the token itself inside one transaction: the policy added in
      // 20261211130000_csat_public_token_policy admits exactly the survey whose
      // token equals it, and nothing else on the table. Read, expiry marking and
      // the conditional claim all happen in that one transaction, so the token
      // setting never escapes it.
      const outcome = await pinClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.csat_token', $1, true)`, token);

        const survey = await tx.csatSurvey.findUnique({ where: { token } });
        if (!survey) return { kind: 'NOT_FOUND' as const };
        if (survey.status === 'RESPONDED') return { kind: 'ALREADY_RESPONDED' as const };

        if (survey.status === 'EXPIRED' || survey.expiresAt.getTime() <= Date.now()) {
          await tx.csatSurvey.updateMany({
            where: { id: survey.id, tenantId: survey.tenantId, status: { not: 'RESPONDED' } },
            data: { status: 'EXPIRED' },
          });
          return { kind: 'EXPIRED' as const };
        }

        // Conditional update: a double-submit from an impatient customer must
        // not overwrite the first answer or resurrect an expired survey.
        const updated = await tx.csatSurvey.updateMany({
          where: {
            id: survey.id,
            tenantId: survey.tenantId,
            status: { in: ['PENDING', 'SENT'] },
            expiresAt: { gt: new Date() },
          },
          data: {
            score,
            comment: comment ?? null,
            status: 'RESPONDED',
            respondedAt: new Date(),
          },
        });
        if (updated.count === 0) return { kind: 'ALREADY_RESPONDED' as const };

        return { kind: 'OK' as const, tenantId: survey.tenantId, ticketId: survey.ticketId };
      });

      if (outcome.kind !== 'OK') return { ok: false as const, code: outcome.kind };

      return {
        ok: true as const,
        tenantId: outcome.tenantId,
        ticketId: outcome.ticketId,
        score,
      };
    },

    /** The report a support lead reads: volume, rate, score, and the splits. */
    async summary(tenantId: string, query: SurveySummaryQuery = {}): Promise<SurveySummary> {
      const createdAt = {
        ...(query.from ? { gte: query.from } : {}),
        ...(query.to ? { lte: query.to } : {}),
      };
      const where = Object.keys(createdAt).length > 0 ? { tenantId, createdAt } : { tenantId };

      const surveys = await prisma.csatSurvey.findMany({
        where,
        select: {
          status: true,
          sentAt: true,
          expiresAt: true,
          score: true,
          respondedAt: true,
          resolutionAssigneeId: true,
          ticket: { select: { channel: true } },
        },
      });

      const now = new Date();
      const reached = (s: typeof surveys[number]) =>
        s.status === 'RESPONDED' || s.status === 'SENT' || (s.status === 'EXPIRED' && s.sentAt != null);
      const open = (s: typeof surveys[number]) => s.status === 'PENDING' || s.status === 'SENT';
      const sent = surveys.filter(reached).length;
      const responded = surveys.filter((s) => s.status === 'RESPONDED' && s.score !== null);
      const pending = surveys.filter((s) => open(s) && s.expiresAt > now).length;
      const expired = surveys.filter((s) => s.status === 'EXPIRED' || (open(s) && s.expiresAt <= now)).length;
      const skipped = surveys.filter((s) => s.status === 'SKIPPED').length;

      const scoreDistribution: Record<string, number> = {
        '1': 0,
        '2': 0,
        '3': 0,
        '4': 0,
        '5': 0,
      };
      for (const survey of responded) {
        const score = survey.score as number;
        scoreDistribution[String(score)] = (scoreDistribution[String(score)] ?? 0) + 1;
      }

      const average = (scores: number[]): number | null =>
        scores.length === 0 ? null : round2(scores.reduce((a, b) => a + b, 0) / scores.length);

      const byChannel = new Map<string, { sent: number; scores: number[] }>();
      for (const survey of surveys) {
        const channel = survey.ticket?.channel ?? 'UNKNOWN';
        const bucket = byChannel.get(channel) ?? { sent: 0, scores: [] };
        if (reached(survey)) bucket.sent += 1;
        if (survey.status === 'RESPONDED' && survey.score !== null) bucket.scores.push(survey.score);
        byChannel.set(channel, bucket);
      }

      const byAssignee = new Map<string | null, number[]>();
      for (const survey of responded) {
        const key = survey.resolutionAssigneeId ?? null;
        const list = byAssignee.get(key) ?? [];
        list.push(survey.score as number);
        byAssignee.set(key, list);
      }

      return {
        period: {
          from: query.from ? query.from.toISOString() : null,
          to: query.to ? query.to.toISOString() : null,
        },
        sent,
        responded: responded.length,
        pending,
        expired,
        skipped,
        responseRate: sent === 0 ? 0 : round2((responded.length / sent) * 100),
        averageScore: average(responded.map((s) => s.score as number)),
        scoreDistribution,
        byChannel: [...byChannel.entries()]
          .map(([channel, bucket]) => ({
            channel,
            sent: bucket.sent,
            responded: bucket.scores.length,
            averageScore: average(bucket.scores),
          }))
          .sort((a, b) => b.sent - a.sent),
        byAssignee: [...byAssignee.entries()]
          .map(([assigneeId, scores]) => ({
            assigneeId,
            responded: scores.length,
            averageScore: average(scores),
          }))
          .sort((a, b) => b.responded - a.responded),
      };
    },
  };
}

export type CsatService = ReturnType<typeof createCsatService>;
export type RespondResult = Awaited<ReturnType<CsatService['respond']>>;
