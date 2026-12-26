// The files contract (M11-10, M12-05, M12-07) as any place for the bytes must keep it, run against the local disk and against S3
// over a local fake (test/files-s3.test.ts). The disk-only details (links, file modes, disk errors) stay in test/files.test.ts.
// Synthetic bytes only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { type Files, FilesError } from '../../src/platform/files/index.ts';

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: unknown) => (e instanceof FilesError ? e.code : `other: ${String(e)}`),
  );

/** `bigBytes` is large enough to need several parts in the S3 adapter under test */
export function filesContract(name: string, make: () => Promise<Files>, bigBytes = 3 * 1024 * 1024): void {
  describe(`${name}: the files contract`, () => {
    it('gives back the exact bytes, for an empty file, a small one and a large stream', async () => {
      const f = await make();
      const t = randomUUID();
      await f.put(t, 'export/empty.json', Buffer.alloc(0));
      expect((await f.get(t, 'export/empty.json')).length).toBe(0);
      const small = Buffer.from('synthetic export line\n');
      await f.put(t, 'export/small.json', small);
      expect((await f.get(t, 'export/small.json')).equals(small)).toBe(true);
      const chunk = randomBytes(64 * 1024);
      const n = Math.ceil(bigBytes / chunk.length);
      const sha = createHash('sha256');
      for (let i = 0; i < n; i++) sha.update(chunk);
      await f.put(t, 'export/big.bin', Readable.from(Array.from({ length: n }, () => chunk)));
      const back = await f.get(t, 'export/big.bin');
      expect(back.length).toBe(n * chunk.length);
      expect(createHash('sha256').update(back).digest('hex')).toBe(sha.digest('hex'));
      expect(await f.digest(t, 'export/big.bin')).toEqual({
        bytes: n * chunk.length,
        sha256: createHash('sha256').update(back).digest('hex'),
      });
    });

    it('a missing file is not_found, and a second put replaces the first', async () => {
      const f = await make();
      const t = randomUUID();
      expect(await codeOf(f.get(t, 'nothing/here.json'))).toBe('not_found');
      expect(await codeOf(f.digest(t, 'nothing/here.json'))).toBe('not_found');
      await f.put(t, 'a.json', Buffer.from('one'));
      await f.put(t, 'a.json', Buffer.from('two'));
      expect((await f.get(t, 'a.json')).toString()).toBe('two');
    });

    it("another tenant's file is not_found, and list shows only the caller's keys, by prefix", async () => {
      const f = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      await f.put(a, 'exports/x/contacts.jsonl', Buffer.from('a-only'));
      await f.put(a, 'exports/y/contacts.jsonl', Buffer.from('a-too'));
      await f.put(b, 'exports/x/deals.jsonl', Buffer.from('b-only'));
      expect(await codeOf(f.get(b, 'exports/x/contacts.jsonl'))).toBe('not_found');
      expect((await f.list(a)).sort()).toEqual(['exports/x/contacts.jsonl', 'exports/y/contacts.jsonl']);
      expect(await f.list(a, 'exports/x/')).toEqual(['exports/x/contacts.jsonl']);
      expect(await f.list(b)).toEqual(['exports/x/deals.jsonl']);
      expect(await f.list(randomUUID())).toEqual([]);
    });

    it('delete then get is not_found; deleting twice or a missing key is fine and touches nothing else', async () => {
      const f = await make();
      const t = randomUUID();
      await f.put(t, 'k/one.json', Buffer.from('1'));
      await f.put(t, 'k/two.json', Buffer.from('2'));
      await f.delete(t, 'k/one.json');
      await f.delete(t, 'k/one.json');
      await f.delete(t, 'k/never.json');
      expect(await codeOf(f.get(t, 'k/one.json'))).toBe('not_found');
      expect((await f.get(t, 'k/two.json')).toString()).toBe('2');
    });

    it("deleteAll takes one tenant's files and answers how many; another tenant stays; a repeat finds none", async () => {
      const f = await make();
      const [t, other] = [randomUUID(), randomUUID()];
      for (const k of ['a.json', 'b/c.json', 'b/d/e.json']) await f.put(t, k, Buffer.from(k));
      await f.put(other, 'a.json', Buffer.from('kept'));
      expect(await f.deleteAll(t)).toBe(3);
      expect(await f.list(t)).toEqual([]);
      expect((await f.get(other, 'a.json')).toString()).toBe('kept');
      expect(await f.deleteAll(t)).toBe(0);
    });

    it('a tenant id that is not a whole UUID is refused everywhere', async () => {
      const f = await make();
      const t = randomUUID();
      for (const bad of ['', t.slice(0, 8), `${t}0`, t.toUpperCase()]) {
        expect(await codeOf(f.deleteAll(bad))).toBe('invalid_tenant');
        expect(await codeOf(f.list(bad))).toBe('invalid_tenant');
      }
    });
  });
}
