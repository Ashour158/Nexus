import { readFileSync } from 'node:fs';
import { isScalar, isSeq, parseDocument } from 'yaml';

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

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);

export function parseContract(text: string, file: string): ContractDocument {
  // Parse the document, including comments on the exception list. Splitting
  // YAML into lines lost prefixes on Windows and missed inline operations.
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(file + ': ' + doc.errors[0].message);
  const spec = doc.toJS();
  const service = spec?.['x-nexus-service'];
  const prefixes = spec?.['x-nexus-prefixes'];
  if (typeof service !== 'string' || !service.trim()) throw new Error(file + ': missing x-nexus-service');
  if (!Array.isArray(prefixes) || !prefixes.length || !prefixes.every(p => typeof p === 'string' && p.startsWith('/'))) {
    throw new Error(file + ': invalid x-nexus-prefixes');
  }

  const undocumented: ContractDocument['undocumented'] = [];
  const inventory = doc.get('x-nexus-undocumented', true);
  if (inventory !== undefined) {
    if (!isSeq(inventory)) throw new Error(file + ': expected an x-nexus-undocumented list');
    for (const item of inventory.items) {
      if (!isScalar(item)) throw new Error(file + ': invalid undocumented route');
      const match = /^([A-Z]+)\s+(\/\S+)$/.exec(String(item.value));
      if (!match || !item.comment?.trim()) {
        throw new Error(file + ': expected an undocumented entry of the form METHOD /path # reason');
      }
      undocumented.push({ method: match[1], path: match[2], reason: item.comment.trim() });
    }
  }

  const operations: DocumentedOperation[] = [];
  for (const [path, item] of Object.entries(spec?.paths ?? {})) {
    for (const method of Object.keys(item ?? {})) {
      if (METHODS.has(method)) operations.push({ method: method.toUpperCase(), path });
    }
  }
  if (!operations.length) throw new Error(file + ': no operations parsed');
  return { file, service, prefixes, undocumented, operations };
}

export function readContract(file: string): ContractDocument {
  return parseContract(readFileSync(file, 'utf8'), file);
}
