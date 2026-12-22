// M12-12a: no file of the backend may use the global `fetch` (or `WebSocket`) unless it is named here. A webhook address
// comes from a customer and is reached only through src/platform/egress, which checks it (PADR-050). Imports of http, net,
// tls and dns are covered by .dependency-cruiser.cjs; a global is not an import, so it needs this test. The files are read
// as syntax, so a comment, a type (`typeof fetch`) and a property named `fetch` do not count.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

/** Each calls one fixed vendor host from our own configuration, never an address a customer typed. */
const ALLOWED = [
  'src/modules/integration/unite-kinds.ts', // Unite
  'src/platform/leadads/graph.ts', // Meta
  'src/platform/messaging/gallabox.ts', // Gallabox
];
const GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource']);
const ROOTS = new Set(['globalThis', 'global']);

function usesGlobalNetwork(source: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    const parent = node.parent;
    if (ts.isIdentifier(node) && GLOBALS.has(node.text)) {
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isMethodSignature(parent)) &&
          parent.name === node);
      if (!isName) found = true;
    }
    // globalThis.fetch, globalThis['fetch'], const { fetch } = globalThis (the last one is seen above)
    if (
      ts.isPropertyAccessExpression(node) &&
      ROOTS.has(node.expression.getText()) &&
      GLOBALS.has(node.name.text)
    )
      found = true;
    if (
      ts.isElementAccessExpression(node) &&
      ROOTS.has(node.expression.getText()) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      GLOBALS.has(node.argumentExpression.text)
    )
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true));
  return found;
}

it('only the named vendor clients use the global fetch', () => {
  const root = join(import.meta.dirname, '..');
  const users = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => join(root, 'src', f))
    .filter((f) => usesGlobalNetwork(readFileSync(f, 'utf8')))
    .map((f) => relative(root, f));
  expect(users.sort()).toEqual(ALLOWED);
});

it('sees each way to use it, and not a comment, a type or a property', () => {
  for (const code of [
    'await fetch(url)',
    'const f = opts.fetch ?? fetch',
    'send({ fetch })',
    'send({ fetch: fetch })',
    'globalThis.fetch(url)',
    "globalThis['fetch'](url)",
    'const { fetch } = globalThis',
    'new WebSocket(url)',
  ])
    expect(usesGlobalNetwork(code), code).toBe(true);
  for (const code of [
    '// fetch(url)',
    'let f: typeof fetch',
    'interface A { fetch?: typeof fetch }',
    'cfg.fetch(url)',
    'page({ fetch: (c) => c })',
  ])
    expect(usesGlobalNetwork(code), code).toBe(false);
});
