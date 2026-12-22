// Every `deprecated: true` of an OpenAPI document, written the way the deprecation table names a part (M12-16).
import type { DeprecatedPart } from '../../src/platform/http/deprecation.ts';

type Node = Record<string, unknown>;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** `GET /v1/x`, or `GET /v1/x body items[].old`. */
const name = (op: string, field?: { in: string; name: string }) =>
  field ? `${op} ${field.in} ${field.name}` : op;

export function partsOfTable(parts: readonly DeprecatedPart[]): string[] {
  return parts.flatMap((p) => p.operations.map((op) => name(op, p.field)));
}

/** The marked parts, plus `unplaced` for a mark the table has no way to name (it must not pass unseen). */
export function partsOfContract(doc: unknown): string[] {
  const root = doc as Node;
  const reached = new Set<Node>();
  const marked = (n: Node): boolean => {
    if (n.deprecated !== true) return false;
    reached.add(n);
    return true;
  };
  const target = (ref: string): unknown =>
    ref
      .replace(/^#\//, '')
      .split('/')
      .reduce<unknown>((n, k) => (n as Node)?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], root);
  const deref = (n: unknown): unknown => (isNode(n) && typeof n.$ref === 'string' ? target(n.$ref) : n);

  // the marked property paths below a schema; a $ref is worked out once, and one inside itself adds nothing
  const known = new Map<string, string[]>();
  const fields = (schema: unknown): string[] => {
    if (!isNode(schema)) return [];
    if (typeof schema.$ref === 'string') {
      const had = known.get(schema.$ref);
      if (had) return had;
      known.set(schema.$ref, []);
      const found = fields(target(schema.$ref));
      known.set(schema.$ref, found);
      return found;
    }
    const out: string[] = [];
    for (const [key, prop] of Object.entries(isNode(schema.properties) ? schema.properties : {})) {
      const p = deref(prop);
      if ((isNode(prop) && marked(prop)) || (isNode(p) && marked(p))) out.push(key);
      for (const below of fields(prop))
        out.push(below.startsWith('[]') ? `${key}${below}` : `${key}.${below}`);
    }
    for (const below of fields(schema.items)) out.push(below.startsWith('[]') ? `[]${below}` : `[].${below}`);
    for (const k of ['allOf', 'oneOf', 'anyOf']) for (const s of list(schema[k])) out.push(...fields(s));
    return out;
  };
  const inContent = (holder: unknown): string[] => {
    const content = isNode(holder) && isNode(holder.content) ? holder.content : {};
    return Object.values(content).flatMap((c) => fields((c as Node).schema));
  };

  const out: string[] = [];
  for (const [path, item] of Object.entries((root.paths ?? {}) as Record<string, Node>))
    for (const method of METHODS) {
      const op = item[method];
      if (!isNode(op)) continue;
      const at = `${method.toUpperCase()} ${path}`;
      if (marked(op)) out.push(name(at));
      for (const raw of [...list(item.parameters), ...list(op.parameters)]) {
        const p = deref(raw);
        if (isNode(p) && marked(p)) out.push(name(at, { in: String(p.in), name: String(p.name) }));
      }
      for (const f of inContent(deref(op.requestBody))) out.push(name(at, { in: 'body', name: f }));
      for (const [status, r] of Object.entries((op.responses ?? {}) as Node))
        if (status.startsWith('2'))
          for (const f of inContent(deref(r))) out.push(name(at, { in: 'response', name: f }));
    }

  const seen = new Set<unknown>();
  const sweep = (n: unknown, where: string): void => {
    if (typeof n !== 'object' || n === null || seen.has(n)) return;
    seen.add(n);
    if (isNode(n) && n.deprecated === true && !reached.has(n)) out.push(`unplaced ${where}`);
    for (const [k, v] of Object.entries(n)) sweep(v, `${where}/${k}`);
  };
  sweep(root, '#');
  return [...new Set(out)];
}

/** What is marked in only one of the two places; empty when they agree. */
export function deprecationMismatch(doc: unknown, parts: readonly DeprecatedPart[]): string[] {
  const contract = new Set(partsOfContract(doc));
  const table = new Set(partsOfTable(parts));
  return [
    ...[...contract].filter((p) => !table.has(p)).map((p) => `only in the contract: ${p}`),
    ...[...table].filter((p) => !contract.has(p)).map((p) => `only in the table: ${p}`),
  ].sort();
}
