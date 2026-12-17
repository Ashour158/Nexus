import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * The route table a service declares, read from its route sources.
 *
 * This is deliberately not derived from the Prisma models or from a list someone
 * maintains by hand: it reads the `app.get('/path', ...)` calls the service
 * registers. For routes declared in loops, expand the known aliases. Report
 * unresolved expressions so a computed path cannot silently escape the check.
 */

/** Fastify writes `:id`, a template literal writes `${id}`, OpenAPI writes `{id}`. */
export function normalizePath(path: string): string {
  return path.replace(/\$\{([^}]+)\}/g, '{$1}').replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

export interface RouteEntry {
  method: string;
  path: string;
  file: string;
}

export interface ScanResult {
  routes: RouteEntry[];
  /** Route calls whose paths could not be resolved from the source. */
  dynamic: Array<{ file: string; method: string }>;
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
/** A register call that mounts a prefix, with the literal default if it uses one. */
const PREFIX_CALL = /prefix:\s*(?:process\.env\.[A-Z0-9_]+(?:\s*\?\?\s*)?)?\s*(['"`])([^'"`]*)\1/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function joinPath(prefix: string, path: string): string {
  if (!prefix) return path;
  if (path.startsWith(prefix)) return path;
  const left = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const right = path.startsWith('/') ? path : '/' + path;
  return left + right;
}

/** Resolve the finite lists used for route aliases and object-specific handlers. */
function loopValues(loop: ts.ForOfStatement, source: ts.SourceFile, name: string): string[] | undefined {
  if (!ts.isVariableDeclarationList(loop.initializer)) return;
  const binding = loop.initializer.declarations[0].name;
  const list = ts.isAsExpression(loop.expression) ? loop.expression.expression : loop.expression;
  if (ts.isArrayLiteralExpression(list) && binding.getText(source) === name) {
    const paths: string[] = [];
    for (const item of list.elements) {
      if (!ts.isStringLiteralLike(item)) return;
      paths.push(item.text);
    }
    return paths;
  }
  if (ts.isArrayBindingPattern(binding) && binding.elements[0]?.getText(source) === name &&
      ts.isCallExpression(list) && list.expression.getText(source) === 'Object.entries') {
    const ref = list.arguments[0]?.getText(source);
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const table = statement.declarationList.declarations.find(d => d.name.getText(source) === ref)?.initializer;
      if (!table || !ts.isObjectLiteralExpression(table)) continue;
      const names: string[] = [];
      for (const property of table.properties) {
        if (!ts.isPropertyAssignment(property) ||
            !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return;
        names.push(property.name.text);
      }
      return names;
    }
  }
}

/** Keep template parameters for search's /search/{path}, but expand static
 * registrations such as /{segment}/:id/notes for every configured entity. */
function routePaths(arg: ts.Expression, source: ts.SourceFile): string[] {
  if (ts.isStringLiteralLike(arg)) return [arg.text];
  const template = ts.isTemplateExpression(arg) && arg.templateSpans.length === 1 ? arg : undefined;
  const variable = template ? template.templateSpans[0].expression : arg;
  if (!ts.isIdentifier(variable)) return [];

  for (let node: ts.Node | undefined = arg.parent; node; node = node.parent) {
    if (ts.isForOfStatement(node)) {
      const values = loopValues(node, source, variable.text);
      if (values) return values.map(value =>
        template ? template.head.text + value + template.templateSpans[0].literal.text : value
      );
    }
    // Some route factories take a path argument and are called with literals.
    if (ts.isArrowFunction(node) && ts.isVariableDeclaration(node.parent)) {
      const index = node.parameters.findIndex(p => p.name.getText(source) === variable.text);
      if (index < 0) continue;
      const factory = node.parent.name.getText(source);
      const paths: string[] = [];
      let unresolved = false;
      function collect(child: ts.Node) {
        if (ts.isCallExpression(child) && child.expression.getText(source) === factory) {
          const path = child.arguments[index];
          if (path && ts.isStringLiteralLike(path)) paths.push(path.text);
          else unresolved = true;
        }
        ts.forEachChild(child, collect);
      }
      collect(source);
      if (unresolved || !paths.length) return [];
      if (template) return [template.head.text + '{' + variable.text + '}' + template.templateSpans[0].literal.text];
      return paths;
    }
  }
  return [];
}

export function scanRouteSource(text: string, file: string): ScanResult {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const routes: RouteEntry[] = [];
  const dynamic: ScanResult['dynamic'] = [];
  const prefix = PREFIX_CALL.exec(text)?.[2] ?? '';

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text.toLowerCase();
      const arg = node.arguments[0];
      if (arg && HTTP_METHODS.includes(method)) {
        const paths = routePaths(arg, source);
        for (const path of paths) {
          if (path.startsWith('/')) routes.push({ method: method.toUpperCase(), path: joinPath(prefix, path), file });
        }
        // Calls to e.g. Map.get(key) are not Fastify registrations.
        const receiver = node.expression.expression.getText(source);
        if (paths.length === 0 && (/^(?:app|r|router|fastify|server)$/.test(receiver) ||
            (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken))) {
          dynamic.push({ file, method: method.toUpperCase() });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { routes, dynamic };
}

/**
 * @param serviceDir  path to `services/<name>`
 * @param routeSubdir defaults to `src/routes`; the whole `src` is scanned when a
 *                    service registers routes elsewhere.
 */
export function scanServiceRoutes(serviceDir: string, routeSubdir = 'src/routes'): ScanResult {
  const dir = resolve(serviceDir, routeSubdir);
  const files = walk(dir);
  const routes: RouteEntry[] = [];
  const dynamic: Array<{ file: string; method: string }> = [];

  for (const file of files) {
    const scan = scanRouteSource(readFileSync(file, 'utf8'), relative(serviceDir, file));
    routes.push(...scan.routes);
    dynamic.push(...scan.dynamic);
  }

  // De-duplicate: the same route can be declared in more than one place (a
  // handler registered twice is a bug, but not a contract problem).
  const seen = new Set<string>();
  const unique = routes.filter((route) => {
    const key = route.method + ' ' + route.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { routes: unique.sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method)), dynamic };
}
