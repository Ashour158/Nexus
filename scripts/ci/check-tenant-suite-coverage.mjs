#!/usr/bin/env node
/**
 * Every service with a prisma schema is in the tenant-suites matrix, or named in
 * scripts/ci/tenant-suite-exclusions.txt with a reason it cannot be, or listed in
 * scripts/ci/tenant-suite-pending.txt as work not yet done.
 *
 * The three numbers are printed separately and mean different things: proved, excluded for a
 * reason, pending. A single "not covered" count would let a to-do list read as a decision.
 *
 * WHY: the matrix covered 2 of the 33 services with a schema, and nothing failed. A check
 * that can only report what it looks at cannot report its own absence, which is the same
 * defect as a register whose entries never expire or a harness that ends in `|| true`. This
 * runs in the same workflow as the matrix, so a service added tomorrow is a red build rather
 * than a missing line somebody has to notice.
 *
 * A stale exclusion fails too: one naming a service that is now in the matrix, or a service
 * that no longer exists. An exemption nobody is using hides the next one that appears.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOW = join(root, '.github/workflows/tenant-suites.yml');
const EXCLUSIONS = join(root, 'scripts/ci/tenant-suite-exclusions.txt');
const PENDING = join(root, 'scripts/ci/tenant-suite-pending.txt');

/** The matrix's service list, read from the workflow that runs it. */
export function matrixServices(workflowText) {
  const lines = workflowText.split('\n');
  const start = lines.findIndex((l) => /^\s{8}service:\s*$/.test(l));
  if (start === -1) throw new Error('tenant-suites.yml: no matrix `service:` block found');
  const indent = lines[start].match(/^\s*/)[0].length;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const item = line.match(/^(\s*)-\s+(\S+)\s*$/);
    if (!item) break;
    if (item[1].length <= indent) break;
    out.push(item[2]);
  }
  if (out.length === 0) throw new Error('tenant-suites.yml: matrix `service:` block is empty');
  return out;
}

/** Services with a prisma schema, by directory name. */
export function schemaServices(servicesDir) {
  return readdirSync(servicesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((name) => existsSync(join(servicesDir, name, 'prisma/schema.prisma')))
    .sort();
}

/** One service per line, comments and blanks ignored. */
export function parsePending(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes('::')) throw new Error(`pending: a reason belongs in the exclusions file: ${line}`);
    if (out.includes(line)) throw new Error(`pending: ${line} is listed twice`);
    out.push(line);
  }
  return out;
}

/** `<service> :: <reason>` lines, comments and blanks ignored. */
export function parseExclusions(text) {
  const out = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('::');
    if (at === -1) throw new Error(`exclusions: line without "::": ${line}`);
    const service = line.slice(0, at).trim();
    const reason = line.slice(at + 2).trim();
    if (!service || !reason) throw new Error(`exclusions: empty service or reason: ${line}`);
    if (out.has(service)) throw new Error(`exclusions: ${service} is listed twice`);
    out.set(service, reason);
  }
  return out;
}

export function check({ matrix, schema, exclusions, pending = [] }) {
  const inMatrix = new Set(matrix);
  const pendingSet = new Set(pending);
  const problems = [];

  const uncovered = schema.filter(
    (s) => !inMatrix.has(s) && !exclusions.has(s) && !pendingSet.has(s)
  );
  for (const s of uncovered) {
    problems.push(
      `${s} has a prisma schema but is in none of: the tenant-suites matrix, ` +
        'scripts/ci/tenant-suite-exclusions.txt (a reason it cannot be), ' +
        'scripts/ci/tenant-suite-pending.txt (work not yet done). Add it where it belongs.'
    );
  }

  for (const [s, reason] of exclusions) {
    if (inMatrix.has(s)) {
      problems.push(
        `${s} is in the tenant-suites matrix and also excluded (${reason}). Remove the ` +
          'exclusion: an exemption that is not being used hides the next one that appears.'
      );
    } else if (!schema.includes(s)) {
      problems.push(
        `${s} is excluded but has no prisma schema any more. Remove the exclusion: a stale ` +
          'reason is how a list of exclusions stops meaning anything.'
      );
    }
  }

  for (const s of pending) {
    if (inMatrix.has(s)) {
      problems.push(
        `${s} is pending and also in the tenant-suites matrix. Remove the pending line: a ` +
          'to-do that is already done makes the count of what is left wrong.'
      );
    } else if (!schema.includes(s)) {
      problems.push(`${s} is pending but has no prisma schema any more. Remove the pending line.`);
    } else if (exclusions.has(s)) {
      problems.push(
        `${s} is both pending and excluded. One of the two is wrong: pending is work not yet ` +
          'done, excluded is a decision that it cannot be.'
      );
    }
  }

  for (const s of matrix) {
    if (!schema.includes(s)) {
      problems.push(`${s} is in the tenant-suites matrix but has no prisma schema.`);
    }
  }

  return {
    problems,
    uncovered,
    covered: schema.filter((s) => inMatrix.has(s)).length,
    excluded: [...exclusions.keys()].filter((s) => schema.includes(s)).length,
    pending: [...pendingSet].filter((s) => schema.includes(s)).length,
  };
}

function main() {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  const matrix = matrixServices(workflow);
  const schema = schemaServices(join(root, 'services'));
  const exclusions = parseExclusions(readFileSync(EXCLUSIONS, 'utf8'));
  const pending = parsePending(readFileSync(PENDING, 'utf8'));
  const { problems, covered, excluded } = check({ matrix, schema, exclusions, pending });

  console.log(
    `Tenant-suite coverage of ${schema.length} services with a schema: ` +
      `${covered} proved in the matrix, ${excluded} excluded for a reason, ` +
      `${pending.length} pending, ${schema.length - covered - excluded - pending.length} unaccounted.`
  );

  if (problems.length > 0) {
    for (const p of problems) console.error(`Fail: ${p}`);
    process.exit(1);
  }
  console.log('Every service with a schema is accounted for.');
}

if (process.argv[1] && process.argv[1].endsWith('check-tenant-suite-coverage.mjs')) main();
