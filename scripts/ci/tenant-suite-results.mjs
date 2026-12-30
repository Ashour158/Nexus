import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { matrixServices } from './check-tenant-suite-coverage.mjs';

const guidedImports = new Set([
  'services/data-service/tests/csv-crm.integration.test.ts',
  'services/data-service/tests/crm-starters.integration.test.ts',
]);

// Use the tracked inventory, independent of Vitest's include/exclude settings.
// The paired Data/CRM test is a separate invocation in the CRM matrix job.
export function expectedFiles(service, tracked, paired = false) {
  if (paired && service !== 'crm-service') throw new Error('Only CRM runs the paired import');
  const prefix = 'services/' + service + '/';
  return tracked.filter(file => paired ? guidedImports.has(file) :
    !guidedImports.has(file) && file.startsWith(prefix) &&
    /^(src|tests?)\/.+\.test\.ts$/.test(file.slice(prefix.length)));
}

export function caseManifest(report, expected) {
  const missing = new Set(expected);
  const cases = [];
  for (const result of report.testResults) {
    const file = relative(process.cwd(), result.name).replaceAll('\\', '/');
    if (!missing.delete(file)) throw new Error('Unexpected or duplicate suite file: ' + file);
    if (!result.assertionResults.length) throw new Error('No assertions collected: ' + file);
    for (const { fullName, status } of result.assertionResults) {
      if (typeof fullName !== 'string' || !fullName.trim()) throw new Error('Unnamed assertion in ' + file);
      cases.push({ file, fullName, status });
    }
  }
  if (missing.size) throw new Error('Missing suite files:\n' + [...missing].sort().join('\n'));
  return cases.sort((a, b) => a.file.localeCompare(b.file) || a.fullName.localeCompare(b.fullName));
}

// A partially skipped file can report success. Check individual assertions, and
// compare each job only with exemptions belonging to that service.
export function checkResults(service, report, allowlist, matrix) {
  if (!matrix.includes(service)) throw new Error('Unknown matrix service: ' + service);
  const allowed = new Set();
  for (const raw of allowlist.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.indexOf(' :: ');
    const owner = line.slice(0, split);
    if (split < 1 || !matrix.includes(owner)) throw new Error('Invalid skip exemption: ' + line);
    if (owner === service) allowed.add(line.slice(split + 4));
  }

  const unexpected = new Set();
  let ran = 0;
  for (const file of report.testResults) {
    let passed = false;
    for (const { status, fullName } of file.assertionResults) {
      if (status === 'passed') {
        passed = true;
      } else if (['skipped', 'pending', 'todo'].includes(status)) {
        if (!allowed.delete(fullName)) unexpected.add(fullName);
      } else {
        throw new Error(service + ': ' + status + ' assertion: ' + fullName);
      }
    }
    if (passed) ran++;
  }
  if (unexpected.size) throw new Error(service + ': unexpected skips:\n' + [...unexpected].join('\n'));
  if (allowed.size) throw new Error(service + ': stale skip exemptions:\n' + [...allowed].join('\n'));
  if (!ran) throw new Error(service + ': no suite file ran');
  return ran;
}

if (process.argv[1]?.endsWith('tenant-suite-results.mjs')) {
  const [, , service, output, manifest, mode] = process.argv;
  const report = JSON.parse(readFileSync(output, 'utf8'));
  const allowlist = readFileSync('scripts/ci/tenant-suite-skip-allowlist.txt', 'utf8');
  const matrix = matrixServices(readFileSync('.github/workflows/tenant-suites.yml', 'utf8'));
  const ran = checkResults(service, report, allowlist, matrix);
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'services/*/*.test.ts'], { encoding: 'utf8' }).split('\0');
  const cases = caseManifest(report, expectedFiles(service, tracked, mode === '--paired-import'));
  if (manifest) writeFileSync(manifest, JSON.stringify(cases, null, 2) + '\n');
  console.log(service + ': ' + ran + ' suite file(s) ran, 0 unexpected skips');
}
