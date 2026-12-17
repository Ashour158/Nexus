import { readFileSync } from 'node:fs';
import { matrixServices } from './check-tenant-suite-coverage.mjs';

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
  const [, , service, output] = process.argv;
  const report = JSON.parse(readFileSync(output, 'utf8'));
  const allowlist = readFileSync('scripts/ci/tenant-suite-skip-allowlist.txt', 'utf8');
  const matrix = matrixServices(readFileSync('.github/workflows/tenant-suites.yml', 'utf8'));
  const ran = checkResults(service, report, allowlist, matrix);
  console.log(service + ': ' + ran + ' suite file(s) ran, 0 unexpected skips');
}
