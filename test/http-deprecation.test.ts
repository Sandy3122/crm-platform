// M12-16: the one table of deprecated parts, its three headers, and its match with `deprecated: true` in the contract.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDeprecations,
  DEPRECATED_PARTS,
  type DeprecatedPart,
} from '../src/platform/http/deprecation.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { deprecationMismatch } from './support/contract-deprecations.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const contract = () => yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Record<string, never>;
const dates = {
  deprecatedOn: '2027-01-01',
  sunsetOn: '2028-01-01',
  link: 'https://docs.example.invalid/changes#a',
};

describe('the table and the contract', () => {
  it('name the same deprecated parts', () => {
    expect(deprecationMismatch(contract(), DEPRECATED_PARTS)).toEqual([]);
  });

  it('a mark in only one of the two places is found, for a route, a query, a body and a response field', () => {
    const schema = (props: object) => ({ content: { 'application/json': { schema: props } } });
    const doc = {
      components: {
        schemas: { Item: { properties: { old: { deprecated: true, type: 'string' } } } },
      },
      paths: {
        '/v1/things/{id}': {
          get: {
            deprecated: true,
            parameters: [{ name: 'sort', in: 'query', deprecated: true }],
            responses: {
              200: schema({
                properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Item' } } },
              }),
            },
          },
          patch: { requestBody: schema({ $ref: '#/components/schemas/Item' }), responses: {} },
        },
      },
    };
    const get = ['GET /v1/things/{id}'];
    const table: DeprecatedPart[] = [
      { ...dates, operations: get },
      { ...dates, operations: get, field: { in: 'query', name: 'sort' } },
      { ...dates, operations: get, field: { in: 'response', name: 'data[].old' } },
      { ...dates, operations: ['PATCH /v1/things/{id}'], field: { in: 'body', name: 'old' } },
    ];
    expect(deprecationMismatch(doc, table)).toEqual([]);
    expect(deprecationMismatch(doc, [])).toHaveLength(4);
    for (const missing of table)
      expect(
        deprecationMismatch(
          doc,
          table.filter((p) => p !== missing),
        ),
      ).toEqual([expect.stringMatching(/^only in the contract: /)]);
    expect(deprecationMismatch({ paths: {} }, table)).toHaveLength(4);
    // a mark where the table cannot name it is reported, not skipped
    expect(
      deprecationMismatch({ paths: {}, components: { headers: { X: { deprecated: true } } } }, []),
    ).toEqual(['only in the contract: unplaced #/components/headers/X']);
  });

  it('a bad entry stops the start: less than 12 months, not a day, a link that is not https', () => {
    const operations = ['GET /v1/locations'];
    expect(() => createDeprecations([{ ...dates, operations }])).not.toThrow();
    for (const bad of [
      { sunsetOn: '2027-12-31' },
      { deprecatedOn: '2027-02-30' },
      { link: 'http://docs.example.invalid/' },
      { link: 'https://docs.example.invalid/>\r\nx: y' },
      { operations: ['/v1/locations'] },
    ])
      expect(() => createDeprecations([{ ...dates, operations, ...bad }])).toThrow(/deprecation table/);
  });
});

describe('the headers', () => {
  let t: TestDb;
  let api: ApiHarness;
  const operations = ['POST /v1/test/things/{id}'];
  beforeAll(async () => {
    t = await createTestDb();
    api = await startApi(t.db, undefined, {
      deprecations: [
        { ...dates, operations: ['GET /v1/locations'] },
        { ...dates, operations, field: { in: 'query', name: 'old' } },
        {
          ...dates,
          operations,
          field: { in: 'body', name: 'items[].old' },
          deprecatedOn: '2026-06-01',
          sunsetOn: '2028-06-01',
          link: 'https://docs.example.invalid/changes#b',
        },
      ],
      configure: ({ app }) => {
        app.post('/v1/test/things/:thingId', async (_req, reply) =>
          reply.header('link', '</next>; rel="next"').send({ ok: true }),
        );
      },
    });
  });
  afterAll(async () => {
    await api?.stop();
    await t?.dispose();
  });
  const notice = (r: Response) => ['deprecation', 'sunset', 'link'].map((h) => r.headers.get(h));
  const post = (query: string, body: unknown) =>
    fetch(`${api.base}/v1/test/things/7${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('a deprecated route sends all three in the RFC formats, on a refusal too; another route sends none', async () => {
    const r = await fetch(`${api.base}/v1/locations`);
    expect(r.status).toBe(401);
    expect(notice(r)).toEqual([
      '@1798761600', // RFC 9745: a structured-field date
      'Sat, 01 Jan 2028 00:00:00 GMT', // RFC 8594: an HTTP date
      '<https://docs.example.invalid/changes#a>; rel="deprecation"; type="text/html", ' +
        '<https://docs.example.invalid/changes#a>; rel="sunset"; type="text/html"',
    ]);
    expect(notice(await fetch(`${api.base}/v1/changes`))).toEqual([null, null, null]);
  });

  it('a deprecated field sends them only when the call used it; two at once give the earliest dates and both pages', async () => {
    expect(notice(await post('', { items: [{ fresh: 1 }] }))).toEqual([null, null, '</next>; rel="next"']);
    expect(notice(await post('?old=1', {}))[0]).toBe('@1798761600');
    const [deprecation, sunset, link] = notice(await post('?old=1', { items: [{}, { old: null }] }));
    expect(deprecation).toBe('@1780272000');
    expect(sunset).toBe('Sat, 01 Jan 2028 00:00:00 GMT');
    expect(link).toMatch(/^<\/next>; rel="next", .*#a>.*#b>/);
  });
});
