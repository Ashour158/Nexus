// node scripts/ci/verify-skips.mjs <root CI run> <tenant suites run>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' });
const dir = mkdtempSync(join(tmpdir(), 'nexus-cases-'));
const read = (path) => JSON.parse(readFileSync(join(dir, path), 'utf8'));
try {
  let sha;
  for (const [index, pattern] of ['root-skips', 'tenant-cases-*'].entries()) {
    const id = process.argv[index + 2];
    assert.match(id, /^\d+$/);
    const run = JSON.parse(gh('run', 'view', id, '--json', 'headSha,conclusion'));
    assert.equal(run.conclusion, 'success');
    sha ??= run.headSha;
    assert.equal(run.headSha, sha, 'Cannot mix releases');
    gh('run', 'download', id, '-p', pattern, '-D', dir);
  }
  const entries = readdirSync(dir, { recursive: true });
  const root = read(entries.find((p) => p.endsWith('root-skips.json')));
  const cases = entries.filter((p) => /tenant-cases-(service|import)\.json$/.test(p)).flatMap(read);
  const key = (a) => JSON.stringify([a.file, a.fullName]);
  const passed = new Map();
  for (const item of cases) {
    if (item.status === 'passed') passed.set(key(item), (passed.get(key(item)) ?? 0) + 1);
  }
  const missing = root.filter((item) => {
    const n = passed.get(key(item)) ?? 0;
    passed.set(key(item), n - 1);
    return n < 1;
  });
  console.log({ sha, skipped: root.length, files: new Set(root.map((a) => a.file)).size, missing });
  if (missing.length) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
