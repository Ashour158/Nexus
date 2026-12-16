#!/usr/bin/env node
/**
 * Refuse a tracked file that still contains conflict markers.
 *
 * Why this exists: a rebase in which `git add -A` follows `git rebase --continue` commits
 * the markers as ordinary text. Nothing complains until a compiler reads the file, and by
 * then the commit is in the branch and the rebase looks finished - on 2026-12-16 that
 * happened to services/integration-service/src/services/webhooks.service.ts, and the only
 * reason it was caught is that the next typecheck happened to run.
 *
 * A file is a conflict when it carries BOTH an opening marker line (`<<<<<<< ` with a ref)
 * and a closing one (`>>>>>>> `). Requiring both is deliberate: a lone `=======` is a
 * Markdown setext underline, and flagging every document with a heading would train people
 * to ignore this check.
 *
 *   node scripts/check-conflict-markers.mjs          # tracked files, exits 1 on a hit
 *   node scripts/check-conflict-markers.mjs --staged # only what is staged (for a hook)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const OPEN = /^<<<<<<< \S/m;
const CLOSE = /^>>>>>>> \S/m;

function trackedFiles(stagedOnly) {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files'];
  return execFileSync('git', args, { encoding: 'utf8' })
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean);
}

const stagedOnly = process.argv.includes('--staged');
const hits = [];
for (const file of trackedFiles(stagedOnly)) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue; // deleted, or binary
  }
  if (text.includes('\u0000')) continue; // binary
  if (OPEN.test(text) && CLOSE.test(text)) hits.push(file);
}

if (hits.length > 0) {
  console.error('Conflict markers are committed in:');
  for (const f of hits) console.error(`  ${f}`);
  console.error('');
  console.error('A rebase committed its markers. Resolve the file and amend, or run');
  console.error('  git grep -n "^<<<<<<< " -- ' + 'the file');
  process.exit(1);
}
console.log(`no conflict markers in ${stagedOnly ? 'the staged files' : 'tracked files'}`);
