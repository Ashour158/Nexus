#!/usr/bin/env node
/**
 * Check that every bare module specifier imported by the given source paths is
 * declared by the package.json of the package that owns the file.
 *
 * WHY THIS EXISTS
 * A pnpm monorepo hoists packages, so `import '@some/thing'` in a service that
 * never declared it resolves fine on a developer machine and fails on a clean
 * tree with `TS2307: Cannot find module`. That has now cost two slices a red
 * pipeline. This turns "check the imports by eye" into a command.
 *
 * USAGE
 *   node scripts/check-test-deps.mjs services/crm-service/src/__tests__ [...]
 *
 * Exits 1 and prints `file: specifier` for anything undeclared. Relative
 * imports, `node:` builtins, the generated Prisma client path and the package's
 * own name are ignored.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SPECIFIER = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
const IGNORED_PREFIXES = ['./', '../', 'node:', '/', 'file:'];

function walk(path, out = []) {
  if (!existsSync(path)) return out;
  const stat = statSync(path);
  if (stat.isFile()) {
    if (/\.(ts|tsx|mts|cts)$/.test(path)) out.push(path);
    return out;
  }
  for (const entry of readdirSync(path)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    walk(join(path, entry), out);
  }
  return out;
}

/** The package.json that owns a file: the nearest one walking up from it. */
function owningPackage(file) {
  let dir = dirname(resolve(file));
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('usage: node scripts/check-test-deps.mjs <path> [path...]');
  process.exit(2);
}

const declaredCache = new Map();
function declaredFor(packageJsonPath) {
  if (!declaredCache.has(packageJsonPath)) {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    declaredCache.set(
      packageJsonPath,
      new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
        pkg.name,
      ])
    );
  }
  return declaredCache.get(packageJsonPath);
}

const violations = [];
const files = targets.flatMap((target) => walk(target));
for (const file of files) {
  const packageJsonPath = owningPackage(file);
  if (!packageJsonPath) continue;
  const declared = declaredFor(packageJsonPath);
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1];
    if (IGNORED_PREFIXES.some((prefix) => specifier.startsWith(prefix))) continue;
    if (specifier.includes('node_modules/')) continue;
    const name = packageName(specifier);
    if (!declared.has(name)) {
      violations.push({ file: file.replace(`${process.cwd()}/`, ''), specifier: name });
    }
  }
}

if (violations.length === 0) {
  console.log(`check-test-deps: ${files.length} files, every import is declared`);
  process.exit(0);
}

console.error('check-test-deps: undeclared imports (they resolve only via a hoist):');
for (const { file, specifier } of violations) console.error(`  ${file}: ${specifier}`);
process.exit(1);
