// The rule that keeps `docs/api/CHANGELOG.md` true (M12-18): what partners see of the contract is written down in
// `api/published-surface.json`, one line per operation and schema. When the contract changes, that file no longer fits and
// `test/api-docs.test.ts` fails. `npm run api:changelog` renews the file, but only when a NEW point in the changelog names
// each changed operation (`GET /v1/changes`) or schema (`Contact`), or an operation that uses the changed schema.
// A change of wording only (descriptions, titles, examples) is not a change for a partner's program and does not count.
import { createHash } from 'node:crypto';
import { type Json, lookUp, operationsOf, publishedContract, refsIn } from './surface.ts';

export interface Snapshot {
  operations: Record<string, string>;
  schemas: Record<string, string>;
  /** the changelog points already used for an earlier change */
  points: string[];
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const WORDING = new Set(['description', 'summary', 'title', 'example', 'examples', 'externalDocs', 'tags']);
const SCHEMA = '#/components/schemas/';
/** below these keys the next level holds names chosen by us, not keywords */
const NAMED = new Set(['properties', 'patternProperties', 'responses', 'headers', 'content', '$defs']);

/** The part of `node` that a program can notice, in a fixed order. Schemas stay references: each has its own line. */
function shape(doc: Json, node: Json, names = false): Json {
  if (Array.isArray(node)) return node.map((n) => shape(doc, n));
  if (node === null || typeof node !== 'object') return node;
  const { $ref: ref, ...rest } = node;
  if (typeof ref === 'string' && !names) {
    const local = Object.keys(rest).length ? { with: shape(doc, rest) } : {};
    return { ...(ref.startsWith(SCHEMA) ? { ref } : shape(doc, lookUp(doc, ref))), ...local };
  }
  return Object.fromEntries(
    Object.keys(node)
      .filter((key) => names || !WORDING.has(key))
      .sort()
      .map((key) => [key, shape(doc, node[key], !names && NAMED.has(key))]),
  );
}

const pointsOf = (changelog: string): string[] =>
  changelog
    .split(/\n(?=- |#|\n)/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith('- '))
    .map((block) => block.replace(/\s+/g, ' '));

export function snapshotOf(contract: Json, changelog: string): Snapshot {
  const doc = publishedContract(contract);
  const sorted = (rows: [string, string][]) => Object.fromEntries(rows.sort(([a], [b]) => (a < b ? -1 : 1)));
  const line = (node: Json) => hash(JSON.stringify(shape(doc, node)));
  return {
    operations: sorted(
      operationsOf(doc).map((o) => [o.name, line({ ...o.op, shared: o.item.parameters ?? [] })]),
    ),
    schemas: sorted(Object.entries(doc.components.schemas as Json).map(([name, s]) => [name, line(s)])),
    points: pointsOf(changelog).map(hash).sort(),
  };
}

const changed = (before: Record<string, string>, now: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => before[k] !== now[k]).sort();

/** What is still missing from the changelog before the snapshot may be renewed. Empty: it may. */
export function missingFromChangelog(contract: Json, changelog: string, before: Snapshot): string[] {
  const now = snapshotOf(contract, changelog);
  const fresh = pointsOf(changelog).filter((point) => !before.points.includes(hash(point)));
  const named = (name: string) => fresh.some((point) => point.includes(`\`${name}\``));
  const doc = publishedContract(contract);
  const users = (schema: string) =>
    operationsOf(doc).filter((o) => refsIn(doc, [o.op, o.item.parameters]).has(SCHEMA + schema));
  return [
    ...changed(before.operations, now.operations).filter((name) => !named(name)),
    ...changed(before.schemas, now.schemas).filter((s) => !named(s) && !users(s).some((o) => named(o.name))),
  ];
}
