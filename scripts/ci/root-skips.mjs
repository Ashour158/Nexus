// Publish assertion identities only. Never upload the raw report, which can include stdout.
import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const [, , input, output] = process.argv;
const report = JSON.parse(readFileSync(input, 'utf8'));
const skipped = report.testResults.flatMap((suite) => {
  const file = relative(process.cwd(), suite.name).replaceAll('\\', '/');
  return suite.assertionResults
    .filter((a) => a.status !== 'passed')
    .map(({ fullName }) => ({ file, fullName }));
});
if (skipped.length !== report.numTotalTests - report.numPassedTests)
  throw Error('Incomplete assertion inventory');
writeFileSync(output, JSON.stringify(skipped));
console.log('Root assertions requiring independent coverage:', skipped.length);
