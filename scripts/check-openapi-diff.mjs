#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';

const methods = /^(get|head|post|put|patch|delete|options|trace)$/;
const metadata = new Set(['description', 'summary', 'example', 'examples', 'title', 'tags', 'externalDocs']);
const types = (schema) => [...new Set([].concat(schema.type ?? [], schema.nullable ? ['null'] : []))].sort();

// Only direct request-body schemas are known inputs. A shared or indirect
// reference could also describe a response, where new enum values can break clients.
function requestOnlySchemas(spec) {
  const inputs = new Set();
  const other = new Set();
  function collect(node, path) {
    if (!node || typeof node !== 'object') return;
    if (node.$ref) {
      const [root, , method, field, content, , key] = path;
      const input = path.length === 7 && root === 'paths' && methods.test(method)
        && field === 'requestBody' && content === 'content' && key === 'schema';
      (input ? inputs : other).add(node.$ref);
    }
    for (const [name, value] of Object.entries(node)) collect(value, [...path, name]);
  }
  collect(spec, []);
  for (const ref of other) inputs.delete(ref);
  return inputs;
}

// Conservative same-version compatibility: adding paths, operations, optional
// fields or response codes is safe. Keep existing wire shapes stable. A new
// major ships beside the old document, not by overwriting its info.version.
export function breakingChanges(base, head) {
  const issues = [];
  const oldInputs = requestOnlySchemas(base);
  const newInputs = requestOnlySchemas(head);
  // A smaller minimum admits additional requests. Limit this to direct,
  // inline numeric inputs. A response, shared ref, or negated/composed schema
  // would have different compatibility rules.
  const directInputs = new Set();
  for (const [url, pathItem] of Object.entries(base.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!methods.test(method)) continue;
      const root = '#/paths/' + url + '/' + method + '/requestBody/content/application/json/schema';
      function collectInput(schema, path) {
        if (!schema || schema.$ref) return;
        if (schema.type === 'number' || schema.type === 'integer') directInputs.add(path);
        if (schema.type === 'array') collectInput(schema.items, path + '/items');
        if (schema.type === 'object') {
          for (const [key, child] of Object.entries(schema.properties ?? {})) {
            if (!key.includes('/')) collectInput(child, path + '/properties/' + key);
          }
        }
      }
      collectInput(operation?.requestBody?.content?.['application/json']?.schema, root);
    }
  }
  function visit(before, after, path) {
    const fail = (message) => issues.push(path + ': ' + message);
    if (isDeepStrictEqual(before, after)) return;
    if (after === undefined) return fail('removed');
    if (Array.isArray(before) && Array.isArray(after) && /\/(allOf|anyOf|oneOf)$/.test(path)) {
      if (before.length !== after.length) return fail('composition changed');
      return before.forEach((entry, i) => visit(entry, after[i], path + '/' + i));
    }
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object'
        || Array.isArray(before) || Array.isArray(after)) return fail('changed');
    const isMap = /\/(properties|schemas|responses|paths|headers|content|securitySchemes)$/.test(path);
    if (!isMap && !isDeepStrictEqual(types(before), types(after))) fail('type or nullability changed');
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const a = before[key], b = after[key];
      if (isMap) {
        if (a !== undefined) visit(a, b, path + '/' + key);
        continue;
      }
      if (metadata.has(key) || ['type', 'nullable', 'openapi'].includes(key)) continue;
      if (key === 'parameters' && Array.isArray(a ?? b)) {
        const params = (items = []) => new Map(items.map((p) => [p.$ref ?? p.in + ':' + p.name, p]));
        const old = params(a), next = params(b);
        for (const [name, value] of old) visit(value, next.get(name), path + '/' + name);
        for (const [name, value] of next) {
          if (!old.has(name) && (value.required || value.$ref)) fail('new required parameter ' + name);
        }
        continue;
      }
      if (key === 'minimum' && directInputs.has(path)
        && Number.isFinite(a) && Number.isFinite(b) && b < a) continue;
      if (key === 'enum' && Array.isArray(a) && Array.isArray(b)) {
        const ref = path.match(/^(#\/components\/schemas\/[^/]+)(?:\/properties\/[^/]+|\/items)*$/)?.[1];
        if (oldInputs.has(ref) && newInputs.has(ref) && b.every((v) => typeof v === 'string')
            && new Set(b).size === b.length && a.every((v) => b.includes(v))) continue;
      }
      if (key === 'required' && Array.isArray(a ?? b)) {
        if (!isDeepStrictEqual([...(a ?? [])].sort(), [...(b ?? [])].sort())) fail('required fields changed');
        continue;
      }
      if (a === undefined && (methods.test(key) || key === 'properties' || key === 'components'
        || (key === 'requestBody' && !b?.required && !b?.$ref))) continue;
      visit(a, b, path + '/' + key);
    }
  }
  visit(base, head, '#');
  return issues;
}

export function readSpec(source, name, current = true) {
  const spec = parse(source);
  if (!spec?.info?.version || !spec?.paths || !Object.keys(spec.paths).length ||
      !/^3\.[01]\.\d+$/.test(spec.openapi) || (current && !spec.openapi.startsWith('3.1.'))) {
    throw new Error(name + ': expected nonempty versioned OpenAPI ' + (current ? '3.1' : '3.x') + ' specification');
  }
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!path.startsWith('/') || !Object.keys(item).some((k) => methods.test(k))) throw new Error('Invalid path ' + path);
    for (const [method, operation] of Object.entries(item)) {
      if (methods.test(method) && !Object.keys(operation.responses ?? {}).length) throw new Error('Missing responses ' + path);
    }
  }
  return spec;
}

function main() {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const ref = process.argv[2] || process.env.OPENAPI_BASE || 'origin/main';
  const base = git('rev-parse', '--verify', '--end-of-options', (/^0+$/.test(ref) ? 'HEAD^' : ref) + '^{commit}');
  const dir = 'docs/openapi/';
  const spec = (name) => /\.(?:ya?ml|json)$/.test(name);
  const previous = git('ls-tree', '-r', '--name-only', base, dir).split('\n').filter(spec);
  const current = readdirSync(dir, { recursive: true }).filter(spec).map((f) => dir + f.replaceAll('\\', '/'));
  if (!previous.length || !current.length) throw new Error('Missing OpenAPI baseline or current specifications');
  const errors = previous.filter((name) => !current.includes(name)).map((name) => name + ': removed');
  for (const name of current) {
    const next = readSpec(readFileSync(name, 'utf8'), name);
    if (!previous.includes(name)) continue;
    const prior = readSpec(git('show', base + ':' + name), name, false);
    errors.push(...breakingChanges(prior, next).map((issue) => name + ' ' + issue));
  }
  if (errors.length) throw new Error('Breaking OpenAPI changes:\n' + errors.join('\n'));
  console.log('OpenAPI: ' + current.length + ' specifications compatible with ' + base);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
