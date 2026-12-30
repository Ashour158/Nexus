// Rebuild the pre-integration clients from an immutable repository revision.
// Run from the CRM root and copy the result to the private pilot's app directory.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import ts from 'typescript';

const revision = '8e520482367fbccab2299fcfbb69f140ac26e002';
const clients = ['leads', 'accounts', 'tickets', 'invoices'].map(name => {
  const source = execFileSync('git', ['show', revision + ':apps/web/src/hooks/use-' + name + '.ts'], { encoding: 'utf8' });
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  return 'const ' + name + '=((require,exports)=>{' + outputText + '\n;return exports})(adapter,{});';
});
writeFileSync('.codex-logs/desk-legacy-hooks.cjs', clients.join('\n'), { mode: 0o600 });
