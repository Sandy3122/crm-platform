// The rule that keeps `docs/api/CHANGELOG.md` true (M12-18): what partners see of the contract is written down in
// `api/published-surface.json`, one line per operation and schema: its checksum, then its name. When the contract changes, that file no longer fits and
// `test/api-docs.test.ts` fails. `npm run api:changelog` renews the file, but only when a NEW point in the changelog names
// each changed operation (`GET /v1/changes`) or schema (`Contact`), or an operation that uses the changed schema.
// The points already there stay as they are: when the contract changes, a reworded old point is not a new one and is refused.
// The test compares with the file on `origin/main` too, so writing the file by hand does not help.
// A change of wording only (descriptions, titles, examples) is not a change for a partner's program and does not count.
import { createHash } from 'node:crypto';
import { type Json, lookUp, operationsOf, publishedContract, refsIn } from './surface.ts';

export interface Snapshot {
  operations: Record<string, string>;
  schemas: Record<string, string>;
  /** `servers` and `securitySchemes`: where the API is, and how a program signs in */
  access: Record<string, string>;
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
    access: {
      securitySchemes: hash(JSON.stringify(shape(doc, doc.components.securitySchemes, true))),
      servers: line(doc.servers),
    },
    points: pointsOf(changelog).map(hash).sort(),
  };
}

// In the file the checksum stands first and the name after it. As the value of a name such as `ServiceToken` it looks like a
// credential, to a secret scanner and to a reader.
const LISTS = ['operations', 'schemas', 'access'] as const;

export function writeSnapshot(snapshot: Snapshot): string {
  const lists = LISTS.map((list) => [
    list,
    Object.entries(snapshot[list]).map(([name, sum]) => `${sum} ${name}`),
  ]);
  return `${JSON.stringify({ ...Object.fromEntries(lists), points: snapshot.points }, null, 2)}\n`;
}

export function readSnapshot(text: string): Snapshot {
  const file = JSON.parse(text) as Record<keyof Snapshot, string[]>;
  const lists = LISTS.map((list) => [
    list,
    Object.fromEntries(
      file[list].map((row) => [row.slice(row.indexOf(' ') + 1), row.slice(0, row.indexOf(' '))]),
    ),
  ]);
  return { ...Object.fromEntries(lists), points: file.points };
}

const changed = (before: Record<string, string>, now: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => before[k] !== now[k]).sort();

export const OLD_POINT_CHANGED = 'an earlier point was changed or removed: put it back, and add a new one';

/** What is still missing from the changelog before the snapshot may be renewed. Empty: it may. */
export function missingFromChangelog(contract: Json, changelog: string, before: Snapshot): string[] {
  const now = snapshotOf(contract, changelog);
  const fresh = pointsOf(changelog).filter((point) => !before.points.includes(hash(point)));
  const named = (name: string) => fresh.some((point) => point.includes(`\`${name}\``));
  const doc = publishedContract(contract);
  const users = (schema: string) =>
    operationsOf(doc).filter((o) => refsIn(doc, [o.op, o.item.parameters]).has(SCHEMA + schema));
  const operations = changed(before.operations, now.operations);
  const schemas = changed(before.schemas, now.schemas);
  const access = changed(before.access, now.access);
  if (!operations.length && !schemas.length && !access.length) return [];
  return [
    ...[...operations, ...access].filter((name) => !named(name)),
    ...schemas.filter((s) => !named(s) && !users(s).some((o) => named(o.name))),
    ...(before.points.every((point) => now.points.includes(point)) ? [] : [OLD_POINT_CHANGED]),
  ];
}
