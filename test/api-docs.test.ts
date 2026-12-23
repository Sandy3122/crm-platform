// M12-18: the partner documentation. The page is one file that works without a network, the guides show the sample files the
// tests run, a change of the contract needs a line in the changelog, and no text names a real address, person or key.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  apiAddress,
  buildDocs,
  checkPage,
  GUIDES,
  GUIDES_DIR,
  readGuides,
  SAMPLE_LINE,
} from '../tools/api-docs/build.ts';
import {
  missingFromChangelog,
  OLD_POINT_CHANGED,
  readSnapshot,
  snapshotOf,
  writeSnapshot,
} from '../tools/api-docs/changelog.ts';
import {
  isPublished,
  isStaffRoute,
  type Json,
  LEFT_OUT,
  LEFT_OUT_TAGS,
  operationsOf,
  PARTNER_TAGS,
  publishedContract,
  readContract,
  refsIn,
  STAFF_MARK,
} from '../tools/api-docs/surface.ts';

const contract = readContract();
const published = publishedContract(contract);
const guides = readGuides();
const samples = readdirSync(join(GUIDES_DIR, 'samples'));
const dir = mkdtempSync(join(tmpdir(), 'crm-docs-test-'));
const networkLog = join(dir, 'network.log');
let page = '';

beforeAll(() => {
  const out = join(dir, 'index.html');
  buildDocs(out, {
    PATH: process.env.PATH,
    HOME: dir,
    NODE_OPTIONS: `--import=${resolve('test/support/no-network.mjs')}`,
    NO_NETWORK_LOG: networkLog,
  });
  page = readFileSync(out, 'utf8');
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the page', () => {
  it('is built without a network (and the guard that proves it does stop a connection)', () => {
    expect(existsSync(networkLog)).toBe(false);
    const log = join(dir, 'guard.log');
    const run = () =>
      execFileSync(process.execPath, ['-e', 'fetch("http://127.0.0.1:45999")'], {
        stdio: 'ignore',
        env: { NODE_OPTIONS: `--import=${resolve('test/support/no-network.mjs')}`, NO_NETWORK_LOG: log },
      });
    expect(run).toThrow();
    expect(readFileSync(log, 'utf8')).toMatch(/connect|lookup/);
  });

  it('makes no request: no script, nothing loaded from an address, and the browser is told to refuse both', () => {
    const found = (what: RegExp) => page.match(what)?.[0]; // not toMatch: it would print the whole page
    expect(found(/<(script|link|iframe|img|object|embed|video|audio|source|base)\b/i)).toBeUndefined();
    expect(found(/\s(src|srcset|poster|action|formaction|on[a-z]+)\s*=\s*["']/i)).toBeUndefined();
    expect(found(/@import|url\(\s*(?!["']?(data:|#))/i)).toBeUndefined();
    expect(page).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;`);
    // what is left are words in the text: example addresses and the name of the SVG format
    const hosts = [...page.matchAll(/https?:\/\/([^\s/"'<>)`&\\]+)/g)].map((m) => m[1] as string);
    const outside = hosts.filter((h) => h !== 'www.w3.org' && !/(^|\.)example\.(com|org|net)$/.test(h));
    expect(outside).toEqual([]);
    const links = [...page.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((m) => m[1] as string);
    // the drawing tool turns the example value of an address field into a link
    expect(links.filter((l) => !l.startsWith('#') && l !== 'http://example.com')).toEqual([]);
  });

  it.each([
    ['a script', '<script>1</script>'],
    ['a picture from outside', '<img src="https://cdn.example.com/x.png">'],
    ['a handler', '<p onclick="x()">x</p>'],
    ['a style from outside', '<style>@import "x.css";</style>'],
    ['an address in the text', '<p>https://cdn.outside.test/x</p>'],
    ['a link that leaves', '<a class="x" href="/somewhere">x</a>'],
  ])('the build refuses to write a page with %s', (_what, bad) => {
    expect(() => checkPage(page)).not.toThrow();
    expect(() => checkPage(page.replace('</body>', () => `${bad}</body>`))).toThrow(
      /the page is not written/,
    );
  });

  it('every link leads to a place on the page, and every guide and published route has one', () => {
    const ids = new Set([...page.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const links = [...page.matchAll(/\shref="#([^"]+)"/g)].map((m) => m[1] as string);
    expect(links.filter((l) => !ids.has(l))).toEqual([]);
    for (const o of operationsOf(published))
      expect(links.some((l) => l.endsWith(`/operation/${o.op.operationId}`))).toBe(true);
    for (const g of guides) expect(page).toContain(`>${g.title}</a>`);
  });
});

describe('the code samples', () => {
  it('a guide holds no code of its own: it names the file, and the page shows that file whole', () => {
    const shown = guides.flatMap((g) => [...g.text.matchAll(SAMPLE_LINE)].map((m) => m[1] as string));
    expect(shown.map((p) => p.slice('samples/'.length)).sort()).toEqual([...samples].sort());
    for (const g of guides) expect(g.text, g.file).not.toMatch(/^\s*(```|~~~)|^ {4,}\S.*[;{]$/m);
    const text = page
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&#x27;/g, "'")
      .replace(/&amp;/g, '&');
    for (const file of samples)
      expect(text.includes(readFileSync(join(GUIDES_DIR, 'samples', file), 'utf8').trimEnd()), file).toBe(
        true,
      );
  });

  it('every sample file is run by test/api-samples.test.ts', () => {
    const tests = ['test/api-samples.test.ts', 'test/support/partner-samples.ts']
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    for (const file of samples) expect(tests, file).toContain(file);
  });
});

describe('what is published', () => {
  const names = operationsOf(published).map((o) => o.name);

  it('every tag of the contract is decided, and a left-out route is neither in the contract copy nor on the page', () => {
    const all = operationsOf(contract);
    expect([...new Set(all.map((o) => o.tag))].sort()).toEqual([...PARTNER_TAGS, ...LEFT_OUT_TAGS].sort());
    for (const name of LEFT_OUT) expect(all.map((o) => o.name)).toContain(name);
    const out = all.filter((o) => !isPublished(o));
    expect(out.length).toBeGreaterThan(100);
    for (const o of out) {
      expect(names).not.toContain(o.name);
      expect(page.includes(`/operation/${o.op.operationId}"`), o.name).toBe(false);
    }
  });

  it('staff routes on the page carry the mark in the contents and in the text, and take no client token', () => {
    const staff = operationsOf(published).filter((o) => isStaffRoute(o.name));
    expect(staff.length).toBe(9);
    for (const o of staff) {
      expect(o.op.summary).toContain(STAFF_MARK);
      expect(o.op.description).toMatch(/^\*\*Staff only\.\*\*/);
      expect(o.op.security).toEqual([{ sessionCookie: [] }]);
      expect(page).toContain(`>${o.op.summary}</a>`);
    }
    expect(names).toContain('POST /v1/oauth/token');
    for (const o of operationsOf(published).filter((x) => !isStaffRoute(x.name)))
      expect(JSON.stringify(o.op.security)).not.toContain('sessionCookie');
  });

  it('holds every schema it uses and no other', () => {
    const used = [...refsIn(published, published.paths)].filter((r) => r.startsWith('#/components/schemas/'));
    expect(used.map((r) => r.split('/').at(-1)).sort()).toEqual(
      Object.keys(published.components.schemas).sort(),
    );
  });
});

describe('the changelog rule', () => {
  const changelog = readFileSync('docs/api/CHANGELOG.md', 'utf8');
  const file = readFileSync('api/published-surface.json', 'utf8');
  const saved = readSnapshot(file);

  it('the contract is the one in the changelog. If this fails: add a point that names what changed, then npm run api:changelog', () => {
    expect(missingFromChangelog(contract, changelog, saved)).toEqual([]);
    expect(snapshotOf(contract, changelog)).toEqual(saved);
  });

  it('in the file no checksum is the value of a name: beside a name with "token" or "key" it reads like a credential', () => {
    expect(writeSnapshot(saved)).toBe(file);
    expect(file).toMatch(/^ {4}"[0-9a-f]{16} POST \/v1\/oauth\/token",$/m);
    expect(file).not.toMatch(/":\s*"/);
  });

  const withChange = (edit: (doc: Json) => void) => {
    const doc = structuredClone(contract);
    edit(doc);
    return doc;
  };
  const point = (text: string) => changelog.replace('\n- ', `\n- ${text}\n- `);

  it.each<[string, (doc: Json) => void, string[], string]>([
    [
      'a new field',
      (d) => {
        d.components.schemas.ChangeEntry.properties.extra = { type: 'string' };
      },
      ['ChangeEntry'],
      'New field `extra` in `GET /v1/changes`.',
    ],
    [
      'a field that has the name of a wording key',
      (d) => {
        d.components.schemas.ChangeEntry.properties.description = { type: 'string' };
      },
      ['ChangeEntry'],
      '`ChangeEntry` has a description.',
    ],
    [
      'a new parameter',
      (d) => d.paths['/v1/changes'].get.parameters.push({ name: 'x', in: 'query' }),
      ['GET /v1/changes'],
      '`GET /v1/changes` takes `x`.',
    ],
    [
      'a deprecated route',
      (d) => {
        d.paths['/v1/tasks'].get.deprecated = true;
      },
      ['GET /v1/tasks'],
      '`GET /v1/tasks` is deprecated.',
    ],
    [
      'another server address',
      (d) => {
        d.servers = [{ url: '/api' }];
      },
      ['servers'],
      'The addresses (`servers`) have changed.',
    ],
    [
      'another way to sign in',
      (d) => {
        d.components.securitySchemes.bearerToken.scheme = 'dpop';
      },
      ['securitySchemes'],
      'Sign-in (`securitySchemes`) has changed.',
    ],
    [
      'a removed route',
      (d) => {
        d.paths['/v1/locations/{id}'].get = undefined;
      },
      ['GET /v1/locations/{id}'],
      '`GET /v1/locations/{id}` is gone.',
    ],
  ])('%s needs a new point that names it', (_what, edit, missing, text) => {
    const doc = withChange(edit);
    expect(snapshotOf(doc, changelog)).not.toEqual(saved);
    expect(missingFromChangelog(doc, changelog, saved)).toEqual(missing);
    expect(missingFromChangelog(doc, point('Something else.'), saved)).toEqual(missing);
    expect(missingFromChangelog(doc, point(text), saved)).toEqual([]);
    // a point that was used before does not count again
    const used = { ...saved, points: snapshotOf(contract, point(text)).points };
    expect(missingFromChangelog(doc, point(text), used)).toEqual(missing);
  });

  it('rewording or removing an old point is not a new point', () => {
    const doc = withChange((d) => {
      d.paths['/v1/tasks'].get.deprecated = true;
    });
    const old = changelog.replace(
      '- First published version',
      '- `GET /v1/tasks` is deprecated. First version',
    );
    expect(old).not.toBe(changelog);
    expect(missingFromChangelog(doc, old, saved)).toEqual([OLD_POINT_CHANGED]);
    expect(missingFromChangelog(contract, old, saved)).toEqual([]); // a better wording alone is fine
  });

  it('api:changelog refuses to start again from nothing', () => {
    const renew = (cwd: string, ...args: string[]) =>
      spawnSync(process.execPath, [resolve('tools/api-docs/renew-changelog.ts'), ...args], {
        cwd,
        encoding: 'utf8',
      });
    const empty = mkdtempSync(join(tmpdir(), 'crm-surface-'));
    mkdirSync(join(empty, 'api'));
    mkdirSync(join(empty, 'docs/api'), { recursive: true });
    for (const file of ['api/openapi.yaml', 'docs/api/CHANGELOG.md']) cpSync(file, join(empty, file));
    try {
      const refused = renew(empty);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('is missing');
      expect(existsSync(join(empty, 'api/published-surface.json'))).toBe(false);
      expect(renew(empty, '--first').status).toBe(0);
      expect(readSnapshot(readFileSync(join(empty, 'api/published-surface.json'), 'utf8'))).toEqual(saved);
      expect(renew(empty, '--first').status).toBe(1);
    } finally {
      rmSync(empty, { recursive: true });
    }
  });

  it('compared with main, every change has a new point: a snapshot written by hand does not hide one', (ctx) => {
    const git = spawnSync('git', ['show', 'origin/main:api/published-surface.json'], { encoding: 'utf8' });
    if (git.status !== 0)
      return ctx.skip('git has no api/published-surface.json on origin/main to compare with');
    expect(missingFromChangelog(contract, changelog, readSnapshot(git.stdout))).toEqual([]);
  });

  it('better wording and a change of a left-out route need none', () => {
    const doc = withChange((d) => {
      d.paths['/v1/changes'].get.description = 'Other words.';
      d.components.schemas.ChangeEntry.properties.version.description = 'Other words.';
      d.paths['/v1/billing'].get.deprecated = true;
    });
    expect(snapshotOf(doc, changelog)).toEqual(saved);
  });
});

describe('the texts', () => {
  const texts = [
    ...guides.map((g): [string, string] => [g.file, g.text]),
    ...samples.map((f): [string, string] => [f, readFileSync(join(GUIDES_DIR, 'samples', f), 'utf8')]),
    ['the published contract', JSON.stringify(published)] as [string, string],
  ];

  it('all guides are in the page, and the placeholder address stands in one file', () => {
    expect(
      readdirSync(GUIDES_DIR)
        .filter((f) => f.endsWith('.md'))
        .sort(),
    ).toEqual([...GUIDES].sort());
    expect(texts.filter(([, t]) => t.includes(apiAddress())).map(([f]) => f)).toEqual(['README.md']);
    expect(page).toContain(apiAddress());
  });

  it.each(texts)('%s: no decision or task number, no name of our parts, no other product', (_file, text) => {
    expect(text).not.toMatch(/PADR|\bM\d{1,2}-\d{2}\b|\bQ-\d{3}\b/);
    expect(text).not.toMatch(
      /src\/|node_modules|graphile|postgres|row.level security|\bRLS\b|keycloak|gallabox/i,
    );
    expect(text).not.toMatch(/\b(zapier|make\.com|n8n|workato|power automate)\b/i);
  });

  it.each(texts)('%s: only reserved addresses, numbers and e-mails, and no private key', (_file, text) => {
    const hosts = [...text.matchAll(/https?:\/\/([^\s/"'<>)`|\\]+)/g)].map((m) => m[1] as string);
    expect(hosts.filter((h) => !/(^|\.)(example\.(com|org|net)|example|invalid|test)$/.test(h))).toEqual([]);
    const mails = [...text.matchAll(/[\w.+-]+@([\w-]+\.[\w.-]+\w)/g)].map((m) => m[1] as string);
    expect(mails.filter((h) => !/(^|\.)(example\.(com|org|net)|example|invalid|test)$/.test(h))).toEqual([]);
    expect(
      text.match(/\+\d[\d ()-]{7,}\d/g)?.filter((n) => !/^\+1 ?202 ?555 ?01\d\d$/.test(n)) ?? [],
    ).toEqual([]);
    expect(
      text.match(
        /BEGIN [A-Z ]*PRIVATE KEY|"d"\s*:|whsk_|whsec_[A-Za-z0-9+/]{8}|sc1\.[0-9a-f]{8}|eyJ[\w-]{10}/,
      )?.[0],
    ).toBeUndefined();
  });

  it('a guide that shows how to read changes in a loop says when to delete a copy, and that these are answers', () => {
    const loops = guides.filter((g) => /resume_cursor|for each entry|starts your sync/i.test(g.text));
    expect(loops.map((g) => g.file)).toEqual(['syncing.md', 'webhooks.md', 'integration-platforms.md']);
    for (const g of loops) {
      for (const word of ['404', '410', '301', '`merged`', '`erased`', '`removed_from_scope`'])
        expect(g.text.includes(word), `${g.file}: ${word}`).toBe(true);
      expect(g.text, g.file).toMatch(/delete (your\s+copy|the record)/i);
      expect(g.text, g.file).toMatch(/answers( here)?,\s+not\s+failures/);
    }
  });

  it('no partner text or sample asks for a sign-in code, a cookie or a second factor', () => {
    // the one place that names them: the warning to administrators
    const warning = /\*\*For administrators: never type your sign-in codes[\s\S]*?\n\n/;
    expect(guides.filter((g) => warning.test(g.text)).map((g) => g.file)).toEqual(['getting-started.md']);
    for (const [file, text] of texts.filter(([f]) => f !== 'the published contract'))
      expect(text.replace(warning, ''), file).not.toMatch(
        /sign-in codes?|codes? (from|by|that comes by) (the |an )?e-?mail|one-time|authenticator|second.factor|2fa|cookie|\/v1\/(auth|me)\//i,
      );
    expect(Object.keys(published.paths).filter((p) => /^\/v1\/(auth|me|signup)\//.test(p))).toEqual([]);
    expect(page).not.toContain('register-client');
  });

  it('every route, right and error code a guide names exists', () => {
    const routes = new Set(operationsOf(published).map((o) => o.name));
    const source = JSON.stringify(contract);
    for (const g of guides) {
      for (const [, name] of g.text.matchAll(/`((?:GET|POST|PUT|PATCH|DELETE) \/v1\/[^`?]+)`/g))
        expect(routes.has(name as string), `${g.file}: ${name}`).toBe(true);
      for (const [, name] of g.text.matchAll(/`([a-z_]+\.(?:view|manage|submit))`/g))
        expect(source.includes(`\`${name}\``), `${g.file}: ${name}`).toBe(true);
      for (const [, code] of g.text.matchAll(/(?:^|[ |])[45]\d\d `([a-z_]+)`/gm))
        expect(source.includes(code as string), `${g.file}: ${code}`).toBe(true);
    }
  });
});
