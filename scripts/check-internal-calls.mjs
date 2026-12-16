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
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
/**
 * The allowlist is a DIRECTORY, one file per entry, not a single JSON blob.
 *
 * One file per entry means two patches that touch different offenders never
 * collide on the same blob, and each entry can be read as its own decision:
 * what the call does, why it has not been migrated, and which slice removes it.
 * The loader is strict on purpose - a malformed entry must fail the gate rather
 * than silently drop an offender from the allowlist.
 */
const ALLOWLIST_DIR = 'scripts/internal-call-allowlist';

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

/** Entry filename for a repo-relative path: slashes become double underscores. */
function entryFilename(file) {
  return `${file.replaceAll('/', '__')}.json`;
}

const BOILERPLATE = [
  'known instance, not fixed in this change',
  'known instance',
  'not fixed in this change',
  'todo',
  'tbd',
];

function fail(message) {
  console.error(`\nFail: ${message}`);
  process.exit(1);
}

/**
 * Reads every entry file and validates it. Any problem is fatal: an entry that
 * cannot be read is an offender nobody is tracking.
 */
function loadAllowlist() {
  const dir = join(ROOT, ALLOWLIST_DIR);
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    fail(`${ALLOWLIST_DIR} is missing; the internal-call allowlist must exist as a directory of entry files`);
    return [];
  }
  if (names.length === 0) {
    fail(`${ALLOWLIST_DIR} is empty; every known offender needs an entry that names a cause and a removal path`);
    return [];
  }

  const entries = [];
  const seen = new Map();
  for (const name of names) {
    const full = join(dir, name);
    let entry;
    try {
      entry = JSON.parse(readFileSync(full, 'utf8'));
    } catch (err) {
      fail(`${ALLOWLIST_DIR}/${name} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.file !== 'string' || entry.file.length === 0) {
      fail(`${ALLOWLIST_DIR}/${name} has no "file" path`);
      continue;
    }
    if (name !== entryFilename(entry.file)) {
      fail(`${ALLOWLIST_DIR}/${name} records "${entry.file}" but lives in a file named for a different path`);
    }
    if (seen.has(entry.file)) {
      fail(`two entries name the same path: ${entry.file} (${seen.get(entry.file)} and ${name})`);
    }
    seen.set(entry.file, name);
    for (const field of ['call', 'notMigrated', 'removedBy']) {
      const value = entry[field];
      if (typeof value !== 'string' || value.trim().length === 0) {
        fail(`${ALLOWLIST_DIR}/${name} has no "${field}"; every entry says what the call does, why it is not migrated, and which slice removes it`);
      }
    }
    const text = `${entry.call} ${entry.notMigrated} ${entry.removedBy}`.toLowerCase();
    const boiler = BOILERPLATE.find((phrase) => text.includes(phrase));
    if (boiler) {
      fail(`${ALLOWLIST_DIR}/${name} says "${boiler}"; name the actual cause and the slice that removes it`);
    }
    entries.push(entry);
  }
  entries.sort((a, b) => a.file.localeCompare(b.file));
  return entries;
}

const check = process.argv.includes('--check');
const list = process.argv.includes('--list');
const allowlist = loadAllowlist();
const allowed = new Set(allowlist.map((entry) => entry.file));

if (list) {
  for (const entry of allowlist) {
    console.log(`${entry.file}`);
    console.log(`  call:        ${entry.call}`);
    console.log(`  not migrated: ${entry.notMigrated}`);
    console.log(`  removed by:  ${entry.removedBy}`);
  }
  process.exit(0);
}

const roots = ['services', 'packages', 'apps'];
const findings = [];
for (const root of roots) {
  for (const file of walk(join(ROOT, root))) {
    if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
    const offenders = findOffenders(file);
    if (offenders.length === 0) continue;
    findings.push({ file: relative(ROOT, file).split(sep).join('/'), offenders });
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
