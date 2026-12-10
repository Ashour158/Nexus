#!/usr/bin/env node
/**
 * Internal-call gate.
 *
 * `INTERNAL_SERVICE_TOKEN` is a shared mesh secret, not a JWT. Sending it as
 * `Authorization: Bearer ...` to another service is always a bug: user-JWT routes
 * answer 401, and callers that treat a 401 as "no data" fail silently. That is
 * exactly how cadence emails stopped being sent and how analytics-backed reports
 * came back empty while looking healthy.
 *
 * This gate fails the build when a service sends the mesh token as a Bearer
 * credential. Internal calls belong on `/api/v1/internal/*` with
 * `x-service-token`, through `callInternalService` from @nexus/service-utils.
 *
 * Usage:
 *   node scripts/check-internal-calls.mjs           # human-readable report
 *   node scripts/check-internal-calls.mjs --check   # exit 1 on a new offender
 *   node scripts/check-internal-calls.mjs --list    # print the allowlist
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const ALLOWLIST_PATH = 'scripts/internal-call-allowlist.json';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.turbo']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** Identifiers in this file that hold the mesh token. */
function tokenIdentifiers(source) {
  const idents = new Set();
  const declaration = /(?:const|let|var)\s+(\w+)\s*=\s*[^;\n]*INTERNAL_SERVICE_TOKEN/g;
  for (const match of source.matchAll(declaration)) idents.add(match[1]);
  return idents;
}

/** Lines that put the mesh token into an Authorization header. */
function findOffenders(file) {
  const source = readFileSync(file, 'utf8');
  if (!source.includes('INTERNAL_SERVICE_TOKEN')) return [];
  const idents = tokenIdentifiers(source);
  const offenders = [];
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    // Comments describe the antipattern too; only code counts.
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    if (!line.includes('Authorization') && !line.includes('authorization')) continue;
    const interpolations = [...line.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]);
    const usesToken = interpolations.some((expression) => {
      if (expression.includes('INTERNAL_SERVICE_TOKEN')) return true;
      return [...idents].some((ident) => new RegExp(`\\b${ident}\\b`).test(expression));
    });
    if (usesToken) offenders.push({ line: index + 1, text: line.trim() });
  }
  return offenders;
}

function loadAllowlist() {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, ALLOWLIST_PATH), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

const check = process.argv.includes('--check');
const list = process.argv.includes('--list');
const allowlist = loadAllowlist();
const allowed = new Set(allowlist.map((entry) => entry.file));

if (list) {
  for (const entry of allowlist) console.log(`${entry.file}\n  ${entry.reason}`);
  process.exit(0);
}

const roots = ['services', 'packages', 'apps'];
const findings = [];
for (const root of roots) {
  for (const file of walk(join(ROOT, root))) {
    if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
    const offenders = findOffenders(file);
    if (offenders.length === 0) continue;
    findings.push({ file: relative(ROOT, file), offenders });
  }
}

const fresh = findings.filter((finding) => !allowed.has(finding.file));
const known = findings.filter((finding) => allowed.has(finding.file));

console.log(`Internal-call gate: ${findings.length} file(s) send the mesh token as a Bearer credential.`);
console.log(`  allowlisted: ${known.length}`);
console.log(`  new:         ${fresh.length}`);
for (const finding of fresh) {
  console.log(`\nNEW  ${finding.file}`);
  for (const offender of finding.offenders) console.log(`  ${offender.line}: ${offender.text}`);
}

if (check && fresh.length > 0) {
  console.error(
    '\nFail: call the other service on /api/v1/internal/* with x-service-token via callInternalService (@nexus/service-utils). INTERNAL_SERVICE_TOKEN is not a JWT.'
  );
  process.exit(1);
}
process.exit(0);
