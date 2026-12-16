#!/usr/bin/env node
/**
 * Fails when INTERNAL_SERVICE_TOKEN is read or compared outside the one module that is
 * allowed to do it: packages/service-utils/src/internal-service-token.ts.
 *
 * Why: eighteen services each wrote their own copy of this check, and one of them
 * (auth-service) failed open when the variable was unset. A security-critical comparison
 * that lives in eighteen places has eighteen chances to be wrong and nowhere to put a
 * previous-token slot. Measured when this guard was written: 191 non-test occurrences of
 * the variable, 78 read sites across 69 files, 18 local helpers.
 *
 * WHAT IT CHECKS
 *   1. No file outside the allowlist reads process.env.INTERNAL_SERVICE_TOKEN.
 *   2. The shared verifier FAILS CLOSED: with no token configured it refuses. A guard that
 *      only checked where the comparison is written, and not what it does when the secret
 *      is missing, would have passed this morning.
 *   3. The allowlist is a ratchet: an entry for a file that no longer reads the variable is
 *      itself a failure, so the list can only shrink.
 *
 * The allowlist below is the work still outstanding, named file by file rather than as a
 * count, so each one can be deleted as it is converted.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SHARED = 'packages/service-utils/src/internal-service-token.ts';
// This guard and its allowlist mention the variable by design; they are not call sites.
const SELF = new Set(['scripts/check-internal-token-compare.mjs', 'scripts/internal-token-allowlist.txt']);

/**
 * Files still reading the variable directly live in scripts/internal-token-allowlist.txt.
 * The list is a ratchet: an entry for a file that no longer reads the variable fails the
 * guard, so it can only shrink. The first version of this guard found 45 such files, not
 * the 18 helpers that prompted it - the outbound senders and the workflow nodes read it
 * too, which is why the consolidation is staged rather than one sweep.
 */
const ALLOWED = new Map();
for (const line of readFileSync(join(ROOT, 'scripts/internal-token-allowlist.txt'), 'utf8').split('\n')) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const [path, ...why] = trimmed.split('|');
  ALLOWED.set(path.trim(), why.join('|').trim());
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.next', 'build']);
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (EXTS.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

const problems = [];
const seen = new Set();

for (const abs of walk(ROOT)) {
  const rel = relative(ROOT, abs).replaceAll('\\', '/');
  if (rel === SHARED || SELF.has(rel)) continue;
  if (rel.startsWith('tests/') || rel.includes('.test.') || rel.includes('__tests__') || rel.includes('/test/')) continue;
  const src = readFileSync(abs, 'utf8');
  if (!src.includes('INTERNAL_SERVICE_TOKEN')) continue;
  // Only a read of the environment counts. Comments and prose mention the name harmlessly.
  if (!/process\.env\.INTERNAL_SERVICE_TOKEN/.test(src)) continue;
  seen.add(rel);
  if (!ALLOWED.has(rel)) {
    problems.push(
      `${rel} reads process.env.INTERNAL_SERVICE_TOKEN directly.\n` +
        `    Compare through verifyInternalServiceToken() from @nexus/service-utils instead.\n` +
        `    Send through currentInternalServiceToken(). This is the check that lived in 18 places.`
    );
  }
}

for (const rel of ALLOWED.keys()) {
  if (!seen.has(rel)) {
    problems.push(`${rel} is in the allowlist but no longer reads the variable. Delete its entry; the list is a ratchet.`);
  }
}

// (2) The shared verifier must fail closed on an unset token, and must accept the current
// token when one is set. This EXECUTES the module in a child process with a controlled
// environment instead of matching its source text, because a guard that only checks where
// the comparison is written would have passed auth-service's defect: that helper was
// written in the right place and returned true when the variable was unset.
function runProbe(env) {
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(join(ROOT, SHARED)).href)});
    let threw = false;
    try { m.currentInternalServiceToken(); } catch { threw = true; }
    console.log(JSON.stringify({
      candidates: m.internalServiceTokenCandidates().length,
      any: m.verifyInternalServiceToken('anything'),
      empty: m.verifyInternalServiceToken(''),
      missing: m.verifyInternalServiceToken(undefined),
      current: m.verifyInternalServiceToken('current-token'),
      previous: m.verifyInternalServiceToken('previous-token'),
      currentThrows: threw,
    }));
  `;
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  if (r.status !== 0) return { error: (r.stderr || r.error?.message || 'probe failed').trim().split('\n').slice(-1)[0] };
  try { return JSON.parse(r.stdout.trim().split('\n').slice(-1)[0]); } catch { return { error: 'probe produced no JSON' }; }
}

const baseEnv = { ...process.env };
delete baseEnv.INTERNAL_SERVICE_TOKEN;
delete baseEnv.INTERNAL_SERVICE_TOKEN_PREVIOUS;

const unset = runProbe(baseEnv);
if (unset.error) {
  problems.push(`could not execute ${SHARED} to assert its behaviour: ${unset.error}`);
} else {
  if (unset.any !== false) problems.push(`${SHARED} PERMITS a request when INTERNAL_SERVICE_TOKEN is unset. A missing secret must look like a closed door.`);
  if (unset.empty !== false) problems.push(`${SHARED} accepts an empty header when INTERNAL_SERVICE_TOKEN is unset.`);
  if (unset.missing !== false) problems.push(`${SHARED} accepts a missing header when INTERNAL_SERVICE_TOKEN is unset.`);
  if (unset.candidates !== 0) problems.push(`${SHARED} yields ${unset.candidates} candidate token(s) with nothing configured; it must yield none.`);
  if (unset.currentThrows !== true) problems.push(`${SHARED} returns an empty current token instead of throwing when the variable is unset.`);
}

const setEnv = { ...baseEnv, INTERNAL_SERVICE_TOKEN: 'current-token', INTERNAL_SERVICE_TOKEN_PREVIOUS: 'previous-token' };
const set = runProbe(setEnv);
if (set.error) {
  problems.push(`could not execute ${SHARED} with a configured token: ${set.error}`);
} else {
  if (set.current !== true) problems.push(`${SHARED} refuses the configured current token.`);
  if (set.previous !== true) problems.push(`${SHARED} refuses INTERNAL_SERVICE_TOKEN_PREVIOUS during a dual-accept window; a rotation needs both branches.`);
  if (set.any !== false) problems.push(`${SHARED} accepts a wrong token.`);
  if (set.missing !== false) problems.push(`${SHARED} accepts a missing header when a token is configured.`);
  if (set.candidates !== 2) problems.push(`${SHARED} yields ${set.candidates} candidate(s) with both tokens set; expected 2.`);
  if (set.currentThrows !== false) problems.push(`${SHARED} throws for currentInternalServiceToken() when the variable is set.`);
}

const oneEnv = { ...baseEnv, INTERNAL_SERVICE_TOKEN: 'current-token' };
const one = runProbe(oneEnv);
if (one.error) {
  problems.push(`could not execute ${SHARED} with only the current token: ${one.error}`);
} else {
  if (one.previous !== false) problems.push(`${SHARED} accepts the previous token when no dual-accept window is configured.`);
  if (one.candidates !== 1) problems.push(`${SHARED} yields ${one.candidates} candidate(s) with only the current token; expected 1.`);
}

// (3) Comparison sites. A file may still READ the variable - that is the ratchet above - but
// a comparison written outside the helper is a second implementation of the check, and it
// decides for itself what an unset token means. Those are zero in scope. The exclusions file
// names the two that cannot delegate yet, each with its reason and the slice that removes it.
const COMPARE_EXCLUSIONS = new Map();
for (const line of readFileSync(join(ROOT, 'scripts/internal-token-compare-exclusions.txt'), 'utf8').split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const [path, ...rest] = t.split('|');
  COMPARE_EXCLUSIONS.set(path.trim(), rest.join('|').trim());
}

const READ = 'process.env.INTERNAL_SERVICE_TOKEN';
for (const rel of seen) {
  const src = readFileSync(join(ROOT, rel), 'utf8');
  if (!src.includes(READ)) continue;
  const lines = src.split('\n');
  let compares = false;
  for (const line of lines) {
    if (!line.includes(READ)) continue;
    const assigned = line.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=.*process\.env\.INTERNAL_SERVICE_TOKEN/);
    if (assigned) {
      const name = assigned[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const cmp = new RegExp(`(===|!==|timingSafeEqual)\\s*\\(?[^\\n]*\\b${name}\\b|\\b${name}\\b[^\\n]*(===|!==|timingSafeEqual)`);
      if (cmp.test(src)) compares = true;
    }
    if (/===|!==|timingSafeEqual/.test(line)) compares = true;
  }
  if (compares && !COMPARE_EXCLUSIONS.has(rel)) {
    problems.push(`${rel} compares INTERNAL_SERVICE_TOKEN outside the shared verifier. Reads may stay in the ratchet; a comparison may not. Delegate to verifyInternalServiceToken(), or add it to scripts/internal-token-compare-exclusions.txt with a reason and the slice that removes it.`);
  }
}
for (const rel of COMPARE_EXCLUSIONS.keys()) {
  if (!seen.has(rel)) {
    problems.push(`${rel} is a comparison exclusion but no longer reads the variable at all. Delete its entry.`);
  }
}

if (problems.length > 0) {
  console.error('check-internal-token-compare: FAILED\n');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(`\n${problems.length} problem(s). The shared verifier is ${SHARED}.`);
  process.exit(1);
}

console.log(
  `check-internal-token-compare: ok - no new direct reads, shared verifier fails closed, ${ALLOWED.size} known file(s) still to convert.`
);
