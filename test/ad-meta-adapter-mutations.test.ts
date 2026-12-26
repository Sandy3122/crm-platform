// M16-13a part 1: the tests of the Meta adapter are trusted only after they fail on a broken adapter. Each case below copies
// src/platform/adresults/meta.ts (and meta-errors.ts) into a temporary folder, plants ONE fault in the copy, and runs the same
// checks the real adapter passes (test/support/meta-rig.ts `scenarios`). The control copy, with no fault, must pass them all; every
// faulty copy must be caught by the check named for it. A fault that no longer matches the source text fails loudly, so a refactor
// cannot turn a mutation into a no-op. Nothing under src/ is touched; the copies live in test/.mutants and are removed afterwards.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { MetaSenderFactory } from './support/meta-rig.ts';
import { type MetaRig, metaRig, scenarios } from './support/meta-rig.ts';

const ROOT = join(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');
const OUT = join(import.meta.dirname, '.mutants');
const FILES = ['meta.ts', 'meta-errors.ts'] as const;

type Edit = { file: (typeof FILES)[number]; from: string; to: string };

/** writes the copy with its imports made absolute, and answers its createMetaSender */
async function copyWith(name: string, edits: Edit[]): Promise<MetaSenderFactory> {
  const dir = join(OUT, name);
  mkdirSync(dir, { recursive: true });
  for (const file of FILES) {
    let text = readFileSync(join(SRC, 'platform/adresults', file), 'utf8');
    for (const e of edits.filter((x) => x.file === file)) {
      if (!text.includes(e.from)) throw new Error(`the fault "${name}" no longer matches ${file}: ${e.from}`);
      text = text.replace(e.from, e.to);
    }
    text = text
      .replaceAll(/from '\.\.\//g, `from '${join(SRC, 'platform')}/`)
      .replaceAll(/from '\.\/(?!meta-errors)/g, `from '${join(SRC, 'platform/adresults')}/`);
    writeFileSync(join(dir, file), text);
  }
  const mod = (await import(join(dir, 'meta.ts'))) as { createMetaSender: MetaSenderFactory };
  return mod.createMetaSender;
}

const rigs: MetaRig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.dispose();
});
afterAll(() => rmSync(OUT, { recursive: true, force: true }));
const rigOf = (make: MetaSenderFactory) => {
  const r = metaRig(make);
  rigs.push(r);
  return r;
};

describe('the control: an untouched copy passes every check', () => {
  it('all the checks pass on a copy with no fault', async () => {
    const make = await copyWith('control', []);
    for (const [name, check] of Object.entries(scenarios))
      await check(rigOf(make)).catch((e) => Promise.reject(new Error(`${name}: ${String(e)}`)));
  });
});

const faults: { name: string; caughtBy: keyof typeof scenarios; edits: Edit[] }[] = [
  {
    name: 'the lead id goes through a JavaScript number (17 digits and more lose digits)',
    caughtBy: 'leadIdDigitForDigit',
    edits: [
      {
        file: 'meta.ts',
        from: 'user.push(`"lead_id":${id.value}`)',
        to: 'user.push(`"lead_id":${Number(id.value)}`)',
      },
    ],
  },
  {
    name: 'the token is put in the address as well',
    caughtBy: 'tokenOnlyInTheBody',
    edits: [
      {
        file: 'meta.ts',
        from: '`${base}/${META_API_VERSION}/${account.datasetId}/events`',
        to: '`${base}/${META_API_VERSION}/${account.datasetId}/events?access_token=${token}`',
      },
    ],
  },
  {
    name: 'a 2xx without "1 received" is called accepted',
    caughtBy: 'twoXxWithoutEventsReceivedIsNotAccepted',
    edits: [
      {
        file: 'meta.ts',
        from: "isObj(parsed) && parsed.events_received === 1 ? { kind: 'accepted' } : { kind: 'no_answer' }",
        to: "{ kind: 'accepted' }",
      },
    ],
  },
  {
    name: 'a 5xx is called a refusal (final) instead of "not known"',
    caughtBy: 'serverErrorIsNotRefused',
    edits: [
      {
        file: 'meta-errors.ts',
        from: "if (status >= 500) return { kind: 'temporary', certainlyNot: false };",
        to: "if (status >= 500) return { kind: 'refused', code: refusalCode(status, code, subcode) };",
      },
    ],
  },
  {
    name: 'an extra key (partner_agent) in the event',
    caughtBy: 'exactKeysOfTheLeadForm',
    edits: [
      {
        file: 'meta.ts',
        from: '`"event_id":${s(m.eventId)}`,',
        to: '`"event_id":${s(m.eventId)}`, `"partner_agent":"synthetic"`,',
      },
    ],
  },
  {
    name: 'a redirect is followed',
    caughtBy: 'redirectIsNotFollowed',
    edits: [{ file: 'meta.ts', from: "redirect: 'error'", to: "redirect: 'follow'" }],
  },
];

describe('a fault planted in a copy is caught', () => {
  for (const f of faults)
    it(`${f.name}: caught by ${f.caughtBy}`, async () => {
      const make = await copyWith(f.caughtBy, f.edits);
      await expect(scenarios[f.caughtBy](rigOf(make))).rejects.toThrow();
    });
});
