// npm run api:docs: one static page with the partner guides (docs/api) and the reference made from `api/openapi.yaml`
// (M12-18). The Redocly tool draws the reference; its page would load a script and fonts from outside, so only the drawn
// HTML is kept, without any script. The result works from a disk without a network.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type Json, operationsOf, publishedContract, readContract } from './surface.ts';

export const GUIDES_DIR = 'docs/api';
/** The guides in reading order. */
export const GUIDES = [
  'README.md',
  'getting-started.md',
  'style-guide.md',
  'syncing.md',
  'webhooks.md',
  'integration-platforms.md',
  'incoming-webhook.md',
  'website-tracking.md',
  'limits.md',
  'versions.md',
  'CHANGELOG.md',
];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
/** as the Redocly tool makes an id from a name */
const idOf = (name: string) => name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');

export interface Guide {
  file: string;
  title: string;
  text: string;
}
export const readGuides = (): Guide[] =>
  GUIDES.map((file) => {
    const text = readFileSync(join(GUIDES_DIR, file), 'utf8');
    return { file, text, title: /^# (.+)$/m.exec(text)?.[1] ?? file };
  });

/** A line that is only a link to a sample file. In the page the file itself takes its place. */
export const SAMPLE_LINE = /^\[`?[^\]]+`?\]\((samples\/[\w.-]+)\)$/gm;
/** The API address the owner has not chosen yet: written in one place, the table of docs/api/README.md. */
export const apiAddress = (): string => {
  const found = /^\| API address \| `(https:\/\/[^`]+)` \|$/m.exec(
    readFileSync(join(GUIDES_DIR, 'README.md'), 'utf8'),
  )?.[1];
  if (!found) throw new Error('docs/api/README.md has no line for the API address');
  return found;
};

function forThePage(guide: Guide, guides: Guide[]): string {
  return guide.text
    .replace(/^# .+\n/, '')
    .replace(SAMPLE_LINE, (_line, path: string) => {
      const code = readFileSync(join(GUIDES_DIR, path), 'utf8').trimEnd();
      return `**${path.slice('samples/'.length)}**\n\n\`\`\`${path.endsWith('.json') ? 'json' : 'js'}\n${code}\n\`\`\``;
    })
    .replace(/\]\(([\w-]+\.md)(?:#[\w-]+)?\)/g, (_link, file: string) => {
      const target = guides.find((g) => g.file === file);
      if (!target) throw new Error(`${guide.file} links to ${file}, which is not a guide`);
      return `](#tag/${idOf(target.title)})`;
    });
}

function contents(guides: Guide[], doc: Json): string {
  const link = (id: string, text: string) => `<li><a href="#${id}">${esc(text)}</a></li>`;
  const operations = operationsOf(doc);
  const sections = (doc.tags as Json[]).map((tag) => {
    const id = `tag/${idOf(tag.name)}`;
    const items = operations
      .filter((o) => o.tag === tag.name)
      .map((o) => link(`${id}/operation/${o.op.operationId}`, o.op.summary));
    return `<li><details><summary>${esc(tag.name)}</summary><ul>${link(id, 'About')}${items.join('')}</ul></details></li>`;
  });
  return (
    `<nav class="contents" aria-label="Contents"><h2>Guides</h2>` +
    `<ul>${guides.map((g) => link(`tag/${idOf(g.title)}`, g.title)).join('')}</ul>` +
    `<h2>Reference</h2><ul>${sections.join('')}</ul></nav>`
  );
}

/** Exactly one match, or the build stops: a new version of the tool may draw another page. */
function cut(html: string, what: RegExp, by: string): string {
  const found = html.match(new RegExp(what.source, `${what.flags}g`))?.length ?? 0;
  if (found !== 1)
    throw new Error(`the Redocly tool made a page this build does not know (${found} × ${what})`);
  return html.replace(what, () => by);
}

/** hosts that may stand in the text: reserved example names, and the name of the SVG format. They are never loaded. */
const HARMLESS_HOST = /^(www\.w3\.org|([\w-]+\.)*example\.(com|org|net))$/;

/** Stops the build when the finished page would run or load something, or leads to an outside address. */
export function checkPage(html: string): void {
  const refuse = (what: string, found: string | undefined) => {
    if (found !== undefined)
      throw new Error(`the page is not written: it holds ${what}: ${found.slice(0, 80)}`);
  };
  const tag = /<(script|link|iframe|frame|img|object|embed|video|audio|source|base|form)\b[^>]*/i;
  refuse('an element that runs or loads something', html.match(tag)?.[0]);
  const attribute = /<[a-z][^>]*\s(src|srcset|poster|action|formaction|on[a-z]+)\s*=[^>]*/i;
  refuse('an attribute that runs or loads something', html.match(attribute)?.[0]);
  refuse('a style that loads something', html.match(/@import[^;]*|url\(\s*(?!["']?(data:|#))[^)]*/i)?.[0]);
  const hosts = [...html.matchAll(/https?:\/\/([^\s/"'<>)`&\\]+)/g)].map((m) => m[1] as string);
  refuse(
    'an outside address',
    hosts.find((h) => !HARMLESS_HOST.test(h)),
  );
  const links = [...html.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((m) => m[1] as string);
  // the drawing tool turns the example value of an address field into a link
  refuse(
    'a link that leaves the page',
    links.find((l) => !l.startsWith('#') && l !== 'http://example.com'),
  );
}

export function buildDocs(outFile: string, env: NodeJS.ProcessEnv = process.env): void {
  const guides = readGuides();
  const doc = publishedContract(readContract());
  const page = {
    ...doc,
    info: { title: 'CRM API for partners', version: doc.info.version },
    servers: [{ url: apiAddress() }],
    tags: [
      ...guides.map((g) => ({ name: g.title, 'x-traitTag': true, description: forThePage(g, guides) })),
      ...doc.tags,
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), 'crm-api-docs-'));
  try {
    const [input, config, drawn] = ['contract.json', 'redocly.yaml', 'page.html'].map((f) =>
      join(dir, f),
    ) as [string, string, string];
    writeFileSync(input, JSON.stringify(page));
    writeFileSync(
      config,
      JSON.stringify({
        openapi: {
          disableSearch: true,
          hideDownloadButtons: true,
          expandResponses: '200,201,202',
          // without a script nobody can open a closed part
          schemasExpansionLevel: 'all',
          jsonSamplesExpandLevel: 'all',
          sortRequiredPropsFirst: true,
          nativeScrollbars: true,
        },
      }),
    );
    execFileSync(
      process.execPath,
      [
        resolve('node_modules/@redocly/cli/bin/cli.js'),
        'build-docs',
        input,
        '--config',
        config,
        '--template',
        resolve('tools/api-docs/template.html'),
        '--disableGoogleFont',
        '--title',
        'CRM API for partners',
        '--output',
        drawn,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...env, REDOCLY_TELEMETRY: 'off', REDOCLY_SUPPRESS_UPDATE_NOTICE: 'true' },
      },
    );
    let html = readFileSync(drawn, 'utf8');
    html = cut(html, /<script src="https:\/\/cdn\.redocly\.com\/[^"]*"[^>]*><\/script>/, '');
    html = cut(html, /<script>\s*const __redoc_state[\s\S]*?<\/script>/, '');
    // its own menu, a menu button and an empty coloured column: they need the script (the contents take their place)
    html = cut(html, /<div class="[^"]*\bmenu-content"[\s\S]*?(?=<div class="[^"]*\bapi-content")/, '');
    html = cut(html, /<div class="[^"]*"><\/div>(?=<\/div><\/div>\s*<\/main>)/, '');
    html = cut(html, /<!--contents-->/, contents(guides, doc));
    checkPage(html);
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, html);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2] ?? 'dist/api-docs/index.html';
  buildDocs(out);
  console.log(`${out} written`);
}
