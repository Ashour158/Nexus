#!/usr/bin/env node
/**
 * Gate coverage: every merge that has landed on main must have a Cold start gate
 * run whose head is that merge's own sha.
 *
 * Why this exists. The gate used to be started by its own `workflow_run` trigger,
 * and that delivery can be dropped: on 2026-12-16 the merge 912e6d94 (a tenant
 * conversion) completed CI successfully and no gate run was ever created for it.
 * Nothing failed, nothing warned, and the conversion's proof was simply absent.
 * Dispatching the gate from CI removes the race; this makes the remaining silence
 * audible, because a dispatch can still fail to happen and "no run exists" should
 * be a named, dated failure rather than something a person has to notice.
 *
 * Four verdicts per merge, and only one of them is a failure:
 *   proved     a gate run on that exact sha concluded success
 *   pending    a gate run on that exact sha exists and has not concluded
 *   covered    no gate of its own, but a later merge on main has a green gate,
 *              and that gate tested a tree containing this commit. It names the
 *              head that covered it. Not a failure: a gate on a later head
 *              subsumes every commit beneath it, so the stack this commit sits in
 *              has been proved to come up from nothing.
 *   uncovered  no gate of its own and nothing above it proved. The only verdict
 *              that exits non-zero.
 *
 * The covered/uncovered split is the difference between a report someone can act
 * on and a number they learn to explain away. Eight "missing" merges reads as a
 * broken pipeline; eight merges under one green head reads as a pipeline working.
 *
 * Usage:
 *   node scripts/ci/check-gate-coverage.mjs                 # last 24 hours
 *   node scripts/ci/check-gate-coverage.mjs --hours 6
 *   node scripts/ci/check-gate-coverage.mjs --json
 *
 * Needs `gh` on PATH and a token with actions:read (GITHUB_TOKEN is enough in a
 * workflow). Exit 1 when any merge in the window is missing its gate.
 */

import { execFileSync } from 'node:child_process';

const GATE_WORKFLOW = 'cold-start-gate.yml';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`--${name} needs a value`);
  }
  return value;
}

const JSON_OUT = process.argv.includes('--json');
const HOURS = Number(arg('hours', '24'));
if (!Number.isFinite(HOURS) || HOURS <= 0) throw new Error('--hours must be a positive number');

function gh(path) {
  const out = execFileSync('gh', ['api', path], {
    encoding: 'utf8',
    // gh reads GH_TOKEN from the environment; it is required rather than
    // optional because a reconciler that silently sees no runs would report a
    // clean set, which is the failure this script exists to catch.
    env: process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(out);
}

const repo =
  arg('repo', process.env.GITHUB_REPOSITORY ?? '') ||
  (() => {
    const out = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
      encoding: 'utf8',
    });
    return out.trim();
  })();

if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
  console.error('gate coverage: no GH_TOKEN/GITHUB_TOKEN in the environment; refusing to report a set it cannot see');
  process.exit(2);
}

const since = new Date(Date.now() - HOURS * 60 * 60 * 1000);

/** Merge commits on main inside the window, oldest first. */
function merges() {
  const commits = gh(`repos/${repo}/commits?sha=main&per_page=100`);
  const rows = [];
  for (const c of commits) {
    const parents = c.parents?.length ?? 0;
    const when = new Date(c.commit.committer.date);
    if (parents < 2) continue;
    if (when < since) continue;
    rows.push({
      sha: c.sha,
      when: c.commit.committer.date,
      subject: (c.commit.message ?? '').split('\n')[0],
    });
  }
  return rows.reverse();
}

/**
 * Every gate run the API will show, keyed by the sha whose images it started.
 *
 * Which sha a run tested is not `head_sha` for a dispatched run: a dispatch's
 * head_sha is whatever main pointed at when it was sent, so a gate for an older
 * merge is stamped with a newer commit. The workflow therefore puts the tag in
 * its run title (`run-name: Cold start gate for <sha>`), and that is what is read
 * here, with head_sha as the fallback for runs created before the title existed.
 */
function gateRuns(mergeShas) {
  const bySha = new Map();
  const runs = gh(`repos/${repo}/actions/workflows/${GATE_WORKFLOW}/runs?per_page=100`).workflow_runs ?? [];
  const titleSha = (title) => {
    const m = /([0-9a-f]{7,40})/.exec(title ?? '');
    if (!m) return null;
    const prefix = m[1];
    const match = mergeShas.find((sha) => sha.startsWith(prefix));
    return match ?? null;
  };
  for (const run of runs) {
    const key = titleSha(run.display_title) ?? run.head_sha;
    if (!key) continue;
    if (!bySha.has(key)) bySha.set(key, []);
    bySha.get(key).push({
      id: run.id,
      status: run.status,
      conclusion: run.conclusion,
      event: run.event,
      created_at: run.created_at,
      title: run.display_title,
    });
  }
  return bySha;
}

const mergeRows = merges();
const gateByHead = gateRuns(mergeRows.map((m) => m.sha));
const rows = mergeRows.map((m) => {
  const runs = gateByHead.get(m.sha) ?? [];
  const green = runs.filter((r) => r.conclusion === 'success');
  const open = runs.filter((r) => r.status !== 'completed');
  const verdict = green.length > 0 ? 'proved' : open.length > 0 ? 'pending' : 'none';
  return { ...m, verdict, runs };
});

// Walk newest first so each merge can name the nearest green head above it. main
// is a first-parent chain, so every later merge is a descendant of every earlier
// one; a merge is covered by the first proved head above it.
let covering = null;
for (let i = rows.length - 1; i >= 0; i -= 1) {
  const row = rows[i];
  if (row.verdict === 'proved') {
    covering = row;
    continue;
  }
  if (row.verdict === 'pending') continue;
  row.verdict = covering ? 'covered' : 'uncovered';
  row.coveredBy = covering ? { sha: covering.sha, subject: covering.subject } : null;
}

const counts = rows.reduce(
  (acc, r) => ({ ...acc, [r.verdict]: (acc[r.verdict] ?? 0) + 1 }),
  { proved: 0, pending: 0, covered: 0, uncovered: 0 }
);

if (JSON_OUT) {
  console.log(JSON.stringify({ repo, hours: HOURS, since: since.toISOString(), counts, merges: rows }, null, 2));
} else {
  console.log(`Gate coverage — ${repo}, merges on main in the last ${HOURS}h`);
  for (const r of rows) {
    const detail =
      r.verdict === 'proved'
        ? `run ${r.runs.find((x) => x.conclusion === 'success').id}`
        : r.verdict === 'pending'
          ? `run ${r.runs.find((x) => x.status !== 'completed').id} (${r.runs.find((x) => x.status !== 'completed').status})`
          : r.verdict === 'covered'
            ? `covered by ${r.coveredBy.sha.slice(0, 8)}`
            : 'no gate, nothing above it proved';
    console.log(`  ${r.verdict.padEnd(9)} ${r.sha.slice(0, 8)}  ${detail.padEnd(28)} ${r.subject.slice(0, 56)}`);
  }
  console.log(
    `\n  proved: ${counts.proved}   covered: ${counts.covered}   pending: ${counts.pending}   uncovered: ${counts.uncovered}   (${rows.length} merge(s))`
  );
}

const uncovered = rows.filter((r) => r.verdict === 'uncovered');
if (uncovered.length > 0) {
  console.error(
    `\nFAIL: ${uncovered.length} merge(s) on main have no Cold start gate of their own and no green gate above them. ` +
      `A gate is the proof that the stack comes up from nothing, and these have no proof at any head:\n` +
      uncovered.map((m) => `  ${m.sha}  ${m.subject}`).join('\n') +
      `\nDispatch it: gh workflow run "Cold start gate" --repo ${repo} -f image_tag=<sha>`
  );
  process.exit(1);
}
