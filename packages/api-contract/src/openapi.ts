import { readFileSync } from 'node:fs';

/**
 * A reader for the subset of OpenAPI these contracts use.
 *
 * The repository has no YAML dependency and adding one to check four documents
 * is not worth a lockfile change, so this reads exactly the structure the
 * contracts are written in: `paths:` at the top level, a path key at two-space
 * indent, a method at four. Everything else in the document is left alone.
 *
 * It fails loudly rather than quietly returning nothing: a document that parses
 * to zero operations is an error, not a passing test.
 */

export interface DocumentedOperation {
  method: string;
  path: string;
}

export interface ContractDocument {
  file: string;
  service: string;
  prefixes: string[];
  /** Routes the document knowingly does not describe, each with a reason. */
  undocumented: Array<{ method: string; path: string; reason: string }>;
  operations: DocumentedOperation[];
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

function topLevelScalar(text: string, key: string): string | null {
  const match = new RegExp('^' + key + ':\\s*(.+)$', 'm').exec(text);
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

function listUnder(text: string, key: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(key + ':'));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) break; // next top-level key
    const item = /^\s*-\s*(.+)$/.exec(line);
    if (item) out.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

/** Reads the `x-nexus-undocumented` list: `- METHOD /path # reason`. */
function undocumentedList(text: string): ContractDocument['undocumented'] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('x-nexus-undocumented:'));
  if (start === -1) return [];
  const out: ContractDocument['undocumented'] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*([A-Za-z]+)\s+(\/\S*)\s*(?:#\s*(.*))?$/.exec(line);
    if (item) {
      out.push({
        method: item[1].toUpperCase(),
        path: item[2],
        reason: (item[3] ?? '').trim() || 'no reason given',
      });
    }
  }
  return out;
}

export function readContract(file: string): ContractDocument {
  const text = readFileSync(file, 'utf8');
  const service = topLevelScalar(text, 'x-nexus-service');
  if (!service) throw new Error(file + ': missing x-nexus-service');

  const prefixes = listUnder(text, 'x-nexus-prefixes');
  const operations: DocumentedOperation[] = [];

  let inPaths = false;
  let currentPath: string | null = null;
  for (const rawLine of text.split('\n')) {
    if (/^paths:\s*$/.test(rawLine)) {
      inPaths = true;
      continue;
    }
    if (!inPaths) continue;
    if (/^\S/.test(rawLine)) break; // end of paths block
    const pathMatch = /^ {2}(\/\S*):\s*$/.exec(rawLine);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    const methodMatch = /^ {4}([a-z]+):\s*$/.exec(rawLine);
    if (methodMatch && currentPath && METHODS.includes(methodMatch[1])) {
      operations.push({ method: methodMatch[1].toUpperCase(), path: currentPath });
    }
  }

  if (operations.length === 0) {
    throw new Error(file + ': no operations parsed — the document is not readable as OpenAPI paths');
  }

  return { file, service, prefixes, undocumented: undocumentedList(text), operations };
}
