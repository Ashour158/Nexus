/**
 * Coding / Numbering Engine — Section 45.
 *
 * Tenant-sc configurable record reference generation with atomic
 * sequence allocation, pattern tokenization, and scope isolation.
 */

import type { MetadataPrisma } from '../prisma.js';
import type { CodingRule, CodingAllocationLog } from '../../../../node_modules/.prisma/metadata-client/index.js';

/* ─── Types ───────────────────────────────────────────────────────────────── */

export interface AllocationContext {
  tenantId: string;
  ownerId?: string;
  territoryId?: string;
  branchId?: string;
  teamId?: string;
  category?: string;
  manualCode?: string;
}

export interface ParsedToken {
  type:
    | 'PREFIX'
    | 'YYYY'
    | 'YY'
    | 'MM'
    | 'DD'
    | 'Q'
    | 'TERRITORY'
    | 'BRANCH'
    | 'DEPT'
    | 'OWNER_INITIALS'
    | 'SEQ'
    | 'CATEGORY'
    | 'TEXT';
  value?: string;
  digits?: number;
}

/* ─── Pattern Parser ──────────────────────────────────────────────────────── */

const TOKEN_REGEX = /\{(PREFIX|YYYY|YY|MM|DD|Q|TERRITORY|BRANCH|DEPT|OWNER_INITIALS|SEQ|CATEGORY)(?::(\d+))?\}/g;

export function parsePattern(pattern: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_REGEX.exec(pattern)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'TEXT', value: pattern.slice(lastIndex, match.index) });
    }
    const type = match[1] as ParsedToken['type'];
    const digits = match[2] ? parseInt(match[2], 10) : undefined;
    tokens.push({ type, digits });
    lastIndex = TOKEN_REGEX.lastIndex;
  }

  if (lastIndex < pattern.length) {
    tokens.push({ type: 'TEXT', value: pattern.slice(lastIndex) });
  }

  return tokens;
}

// A resetting counter needs the corresponding date in the visible code.
// Reject malformed padding before a bad configuration can stop registration.
export function validNumberingFormat(rule: Pick<CodingRule, 'pattern'|'sequenceScope'|'resetPolicy'>) {
  const {pattern,sequenceScope,resetPolicy} = rule;
  const tokens = parsePattern(pattern);
  if (!tokens.some(token => token.type === 'SEQ') || tokens.some(token =>
    token.type === 'TEXT' && /[{}]/.test(token.value ?? '') ||
    token.digits !== undefined && (token.type !== 'SEQ' || token.digits < 1 || token.digits > 18))) return false;
  const daily = resetPolicy === 'DAILY';
  const monthly = daily || resetPolicy === 'MONTHLY' || sequenceScope === 'MONTH';
  const yearly = monthly || resetPolicy === 'YEARLY' || sequenceScope === 'YEAR';
  return (!daily || pattern.includes('{DD}')) && (!monthly || pattern.includes('{MM}')) &&
    (!yearly || /\{YYYY\}|\{YY\}/.test(pattern));
}

/* ─── Scope Resolver ──────────────────────────────────────────────────────── */

export function resolveScopeKey(
  rule: Pick<CodingRule, 'sequenceScope' | 'resetPolicy'>,
  ctx: AllocationContext,
  now = new Date()
): string {
  const parts: string[] = [];

  switch (rule.sequenceScope) {
    case 'TENANT':
      parts.push(ctx.tenantId);
      break;
    case 'MODULE':
      parts.push(ctx.tenantId, 'module');
      break;
    case 'YEAR':
      parts.push(ctx.tenantId, String(now.getUTCFullYear()));
      break;
    case 'MONTH':
      parts.push(ctx.tenantId, `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`);
      break;
    case 'TERRITORY':
      parts.push(ctx.tenantId, ctx.territoryId ?? 'default');
      break;
    case 'BRANCH':
      parts.push(ctx.tenantId, ctx.branchId ?? 'default');
      break;
    case 'TEAM':
      parts.push(ctx.tenantId, ctx.teamId ?? 'default');
      break;
    case 'CATEGORY':
      parts.push(ctx.tenantId, ctx.category ?? 'default');
      break;
    default:
      parts.push(ctx.tenantId);
  }

  // Keep the existing scope when it already resets at least as often.
  // Otherwise use a new dated bucket. Older numbers remain reserved forever.
  const date = now.toISOString().slice(0,10);
  if (rule.resetPolicy === 'DAILY') parts.push('day', date);
  if (rule.resetPolicy === 'MONTHLY' && rule.sequenceScope !== 'MONTH') parts.push('month', date.slice(0,7));
  if (rule.resetPolicy === 'YEARLY' && !['YEAR','MONTH'].includes(rule.sequenceScope)) parts.push('year', date.slice(0,4));
  return parts.join(':');
}

/* ─── Code Renderer ───────────────────────────────────────────────────────── */

export function renderCode(
  tokens: ParsedToken[],
  rule: Pick<CodingRule, 'prefix' | 'separator'>,
  sequence: number,
  ctx: AllocationContext,
  now = new Date()
): string {
  const hasLiteralText = tokens.some((t) => t.type === 'TEXT');
  const parts: string[] = [];

  for (const token of tokens) {
    if (token.type === 'TEXT') {
      parts.push(token.value ?? '');
      continue;
    }

    let value = '';
    switch (token.type) {
      case 'PREFIX':
        value = rule.prefix;
        break;
      case 'YYYY':
        value = String(now.getUTCFullYear());
        break;
      case 'YY':
        value = String(now.getUTCFullYear()).slice(-2);
        break;
      case 'MM':
        value = String(now.getUTCMonth() + 1).padStart(2, '0');
        break;
      case 'DD':
        value = String(now.getUTCDate()).padStart(2, '0');
        break;
      case 'Q':
        value = `Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
        break;
      case 'TERRITORY':
        value = ctx.territoryId ?? 'XX';
        break;
      case 'BRANCH':
        value = ctx.branchId ?? 'XX';
        break;
      case 'DEPT':
        value = ctx.teamId ?? 'XX';
        break;
      case 'OWNER_INITIALS':
        value = ctx.ownerId ? ctx.ownerId.slice(0, 2).toUpperCase() : 'XX';
        break;
      case 'SEQ':
        value = String(sequence).padStart(token.digits ?? 6, '0');
        break;
      case 'CATEGORY':
        value = ctx.category ?? 'GEN';
        break;
    }

    if (value !== '') {
      parts.push(value);
    }
  }

  if (hasLiteralText) {
    return parts.join('');
  }
  return parts.join(rule.separator);
}

/* ─── Service Factory ─────────────────────────────────────────────────────── */

export function createCodingService(prisma: MetadataPrisma) {
  /* ─── Sequence Allocator ──────────────────────────────────────────────── */

  async function allocateNextSequence(
    tenantId: string,
    entityType: string,
    scopeKey: string,
    minimum = 1
  ): Promise<number> {
    // Atomic upsert includes the very first two concurrent allocations.
    const result = await prisma.codingSequence.upsert({
      where: { tenantId_entityType_scopeKey: { tenantId, entityType, scopeKey } },
      create: { tenantId, entityType, scopeKey, nextValue: minimum + 1 },
      update: { nextValue: { increment: 1 } },
    });
    if (result.nextValue > minimum) return result.nextValue - 1;
    // A raised starting number must also apply to a scope already in use.
    // A conditional write reserves the floor once, even with competing writers.
    const reserved = await prisma.codingSequence.updateMany({
      where:{tenantId,entityType,scopeKey,nextValue:{lte:minimum}},
      data:{nextValue:minimum+1},
    });
    if (reserved.count===1) return minimum;
    const after = await prisma.codingSequence.update({
      where: {tenantId_entityType_scopeKey:{tenantId,entityType,scopeKey}},
      data:{nextValue:{increment:1}},
    });
    return after.nextValue-1;
  }

  async function registerRecord(tenantId: string, entityType: string, entityId: string,
    actorId: string, sourceCode?: string) {
    const key = { tenantId, entityType, registrationKey: entityId };
    const existing = await prisma.codingAllocationLog.findFirst({ where: key });
    if (existing) return existing;

    // The source document keeps its legal number. The independent filing
    // reference never updates the underlying financial or customer record.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        let allocation;
        if (entityType === 'ACCOUNT' && sourceCode && !attempt) {
          allocation = { code: sourceCode, ruleId: 'source', scopeKey: 'source' };
        } else {
          try {
            allocation = await allocateCode(tenantId, entityType, { tenantId });
          } catch (error) {
            if (!(error instanceof Error && error.message.startsWith('NO_CODING_RULE'))) throw error;
            const next = await allocateNextSequence(tenantId, entityType, 'register');
            allocation = { code: entityType + '-' + String(next).padStart(6, '0'),
              ruleId: 'default', scopeKey: 'register' };
          }
        }
        return await prisma.codingAllocationLog.create({
          data: { ...key, ...allocation, entityId, allocatedBy: actorId, sourceCode: sourceCode || null },
        });
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002') throw error;
        const winner = await prisma.codingAllocationLog.findFirst({ where: key });
        if (winner) return winner;
      }
    }
    throw new Error('CODE_CONFLICT: Cannot register a unique reference');
  }

  /* ─── Public API ──────────────────────────────────────────────────────── */

  async function previewCode(
    rule: CodingRule,
    ctx: AllocationContext,
    sampleSequence?: number
  ): Promise<string> {
    const tokens = parsePattern(rule.pattern);
    const seq = sampleSequence ?? rule.nextSequence;
    return renderCode(tokens, rule, seq, ctx);
  }

  async function allocateCode(
    tenantId: string,
    entityType: string,
    ctx: AllocationContext
  ): Promise<{ code: string; ruleId: string; scopeKey: string }> {
    const rule = await prisma.codingRule.findFirst({
      where: {
        tenantId,
        entityType,
        isActive: true,
        OR: [
          { effectiveFrom: null },
          { effectiveFrom: { lte: new Date() } },
        ],
      },
      orderBy: { effectiveFrom: 'desc' },
    });

    if (!rule) {
      // Reserve the same default account reference the register would issue.
      // A configured sequence still takes precedence. Never apply this fallback
      // to legal documents or manual overrides.
      if (entityType === 'ACCOUNT' && !ctx.manualCode) {
        const next = await allocateNextSequence(tenantId, entityType, 'register');
        return { code: 'ACCOUNT-' + String(next).padStart(6, '0'), ruleId: 'default', scopeKey: 'register' };
      }
      throw new Error(`NO_CODING_RULE: No active coding rule for ${entityType}`);
    }

    if (ctx.manualCode) {
      if (!rule.isManualOverrideAllowed) {
        throw new Error('MANUAL_OVERRIDE_NOT_ALLOWED');
      }
      const existing = await prisma.codingAllocationLog.findFirst({
        where: { tenantId, entityType, code: ctx.manualCode },
      });
      if (existing) {
        throw new Error('CODE_ALREADY_EXISTS');
      }
      return { code: ctx.manualCode, ruleId: rule.id, scopeKey: 'manual' };
    }

    const tokens = parsePattern(rule.pattern);
    // A slow reservation can cross midnight. The sequence and its printed
    // date must always come from the same instant.
    const now = new Date();
    const scopeKey = resolveScopeKey(rule, ctx, now);
    const seq = await allocateNextSequence(tenantId, entityType, scopeKey, rule.nextSequence);
    const code = renderCode(tokens, rule, seq, ctx, now);

    // Verify uniqueness (race-condition guard)
    const existing = await prisma.codingAllocationLog.findFirst({
      where: { tenantId, entityType, code },
    });
    if (existing) {
      // Retry once with next sequence
      const seq2 = await allocateNextSequence(tenantId, entityType, scopeKey, rule.nextSequence);
      const code2 = renderCode(tokens, rule, seq2, ctx, now);
      const existing2 = await prisma.codingAllocationLog.findFirst({
        where: { tenantId, entityType, code: code2 },
      });
      if (existing2) {
        throw new Error('CODE_CONFLICT: Unable to allocate unique code after retry');
      }
      return { code: code2, ruleId: rule.id, scopeKey };
    }

    return { code, ruleId: rule.id, scopeKey };
  }

  async function logAllocation(
    tenantId: string,
    entityType: string,
    entityId: string,
    code: string,
    ruleId: string,
    scopeKey: string,
    actorId: string,
    isManualOverride = false
  ): Promise<CodingAllocationLog> {
    return prisma.codingAllocationLog.create({
      data: {
        tenantId,
        entityType,
        entityId,
        code,
        ruleId,
        scopeKey,
        allocatedBy: actorId,
        isManualOverride,
      },
    });
  }

  /* ─── Coding Rule CRUD ────────────────────────────────────────────────── */

  async function listCodingRules(tenantId: string, entityType?: string): Promise<CodingRule[]> {
    return prisma.codingRule.findMany({
      where: { tenantId, ...(entityType ? { entityType } : {}) },
      orderBy: [{ entityType: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async function getCodingRule(tenantId: string, id: string): Promise<CodingRule | null> {
    return prisma.codingRule.findFirst({
      where: { id, tenantId },
    });
  }

  async function createCodingRule(
    tenantId: string,
    data: Omit<CodingRule, 'id' | 'createdAt' | 'updatedAt' | 'tenantId'>
  ): Promise<CodingRule> {
    return prisma.codingRule.create({
      data: { ...data, tenantId },
    });
  }

  async function updateCodingRule(
    tenantId: string,
    id: string,
    data: Partial<Omit<CodingRule, 'id' | 'createdAt' | 'updatedAt' | 'tenantId'>>
  ): Promise<CodingRule> {
    return prisma.codingRule.update({
      where: { id_tenantId: { id, tenantId } },
      data,
    });
  }

  async function activateCodingRule(
    tenantId: string,
    id: string,
    effectiveFrom?: Date
  ): Promise<CodingRule> {
    return prisma.codingRule.update({
      where: { id_tenantId: { id, tenantId } },
      data: { isActive: true, effectiveFrom: effectiveFrom ?? new Date() },
    });
  }

  return {
    registerRecord,
    previewCode,
    allocateCode,
    logAllocation,
    listCodingRules,
    getCodingRule,
    createCodingRule,
    updateCodingRule,
    activateCodingRule,
  };
}
