import { Db } from './threading.service.js';

export const TEMPLATE_VAR = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

/** Variable names referenced by a template body or subject. */
export function extractVariables(...sources: Array<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const src of sources) {
    if (!src) continue;
    for (const m of src.matchAll(TEMPLATE_VAR)) found.add(m[1]);
  }
  return [...found].sort();
}

export interface RenderResult {
  subject: string;
  body: string;
  missing: string[];
}

/**
 * Render `{{variable}}` placeholders. Unknown variables are reported, not left
 * in the output and not silently blanked: a rep must not send "Hi {{name}}".
 */
export function renderTemplate(
  template: { subject: string; body: string },
  vars: Record<string, string | number | null | undefined>
): RenderResult {
  const missing: string[] = [];
  const substitute = (src: string) =>
    src.replace(TEMPLATE_VAR, (_all, name: string) => {
      const value = vars[name];
      if (value === undefined || value === null || value === '') {
        if (!missing.includes(name)) missing.push(name);
        return '';
      }
      return String(value);
    });
  return { subject: substitute(template.subject), body: substitute(template.body), missing };
}

export async function listTemplates(prisma: Db, opts: { tenantId: string; activeOnly?: boolean; category?: string | null }) {
  const where: Record<string, unknown> = { tenantId: opts.tenantId };
  if (opts.activeOnly) where.isActive = true;
  if (opts.category) where.category = opts.category;
  return prisma.emailTemplate.findMany({ where, orderBy: { name: 'asc' } });
}

export async function getTemplate(prisma: Db, opts: { tenantId: string; id?: string; name?: string }) {
  if (opts.id) return prisma.emailTemplate.findFirst({ where: { tenantId: opts.tenantId, id: opts.id } });
  if (opts.name) return prisma.emailTemplate.findFirst({ where: { tenantId: opts.tenantId, name: opts.name } });
  return null;
}

export async function createTemplate(
  prisma: Db,
  input: { tenantId: string; name: string; subject: string; body: string; category?: string; createdBy?: string | null }
) {
  const variables = extractVariables(input.subject, input.body);
  return prisma.emailTemplate.create({
    data: {
      tenantId: input.tenantId,
      name: input.name,
      subject: input.subject,
      body: input.body,
      category: input.category ?? 'general',
      variables,
      isActive: true,
      createdBy: input.createdBy ?? null,
    },
  });
}

export async function updateTemplate(
  prisma: Db,
  input: { tenantId: string; id: string; name?: string; subject?: string; body?: string; category?: string; isActive?: boolean }
) {
  const existing = await prisma.emailTemplate.findFirst({ where: { tenantId: input.tenantId, id: input.id } });
  if (!existing) return null;
  const subject = input.subject ?? existing.subject;
  const body = input.body ?? existing.body;
  return prisma.emailTemplate.update({
    where: { id: existing.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.subject !== undefined ? { subject } : {}),
      ...(input.body !== undefined ? { body } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      variables: extractVariables(subject, body),
    },
  });
}

export async function deleteTemplate(prisma: Db, opts: { tenantId: string; id: string }) {
  const existing = await prisma.emailTemplate.findFirst({ where: { tenantId: opts.tenantId, id: opts.id } });
  if (!existing) return false;
  await prisma.emailTemplate.deleteMany({ where: { id: existing.id } });
  return true;
}
