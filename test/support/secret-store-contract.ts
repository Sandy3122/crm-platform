// The SecretStore contract (M3-03, M12-06c), run against every store: in memory and local file (test/secrets.test.ts) and AWS
// Secrets Manager over a local fake (test/secrets-aws.test.ts). Pure, synthetic values only.
import { describe, expect, it } from 'vitest';
import {
  isStored,
  newSecretRef,
  SecretError,
  type SecretRef,
  type SecretStore,
} from '../../src/platform/secrets/index.ts';

export const ONE = '01900000-0000-7000-8000-0000000000a1';
/** differs from ONE in the last character only */
export const TWO = '01900000-0000-7000-8000-0000000000a2';

export const code = (fn: () => Promise<unknown>) =>
  fn().then(
    () => 'no error',
    (e: unknown) => (e instanceof SecretError ? e.code : `other: ${String(e)}`),
  );

export function secretStoreContract(name: string, make: () => Promise<SecretStore>): void {
  describe(`${name}: the SecretStore contract`, () => {
    it('put, reveal, rotate, remove', async () => {
      const s = await make();
      const ref = await s.put(ONE, 'unite_connection', 'synthetic-app-key-1');
      expect(await s.reveal(ref)).toBe('synthetic-app-key-1');
      await s.rotate(ref, 'synthetic-app-key-2');
      expect(await s.reveal(ref)).toBe('synthetic-app-key-2');
      await s.remove(ref);
      expect(await code(() => s.reveal(ref))).toBe('not_found');
    });

    it('isStored: true while a value is there, false before and after, and never the value', async () => {
      const s = await make();
      const ref = newSecretRef('unite_connection');
      expect(await isStored(s, ref)).toBe(false);
      await s.putAt(ONE, ref, 'synthetic-app-key-1');
      expect(await isStored(s, ref)).toBe(true);
      await s.remove(ref);
      expect(await isStored(s, ref)).toBe(false);
    });

    it('a reference made first is filled once, and a crash before that leaves nothing in the store', async () => {
      const s = await make();
      const ref = newSecretRef('webhook_key');
      expect(await code(() => s.reveal(ref))).toBe('not_found');
      await s.putAt(ONE, ref, 'first');
      expect(await code(() => s.putAt(ONE, ref, 'second'))).toBe('invalid');
      expect(await s.reveal(ref)).toBe('first');
      expect(await code(() => s.putAt(ONE, 'nope' as SecretRef, 'x'))).toBe('not_found');
    });

    it('a reference reveals nothing about the value and two puts give two references', async () => {
      const s = await make();
      const a = await s.put(ONE, 'unite_connection', 'same-value');
      const b = await s.put(ONE, 'unite_connection', 'same-value');
      expect(a).not.toBe(b);
      expect(a).toMatch(/^sec_unite_connection_[0-9a-f]{32}$/);
      expect(a).not.toContain('same-value');
    });

    it('unknown and malformed references answer the same way; the error never carries the value', async () => {
      const s = await make();
      await s.put(ONE, 'unite_connection', 'very-secret-value');
      for (const ref of [
        'nope',
        '',
        'sec_unite_connection_00000000000000000000000000000000',
        '../../etc/passwd',
      ])
        expect(await code(() => s.reveal(ref as SecretRef)), ref).toBe('not_found');
      const err = await s.reveal('nope' as SecretRef).catch((e: Error) => e);
      expect(String((err as Error).message)).not.toContain('very-secret-value');
      expect(await code(() => s.rotate('nope' as SecretRef, 'x'))).toBe('not_found');
      expect(await code(() => s.remove('nope' as SecretRef))).toBe('not_found');
    });

    it('refuses an empty value and a bad purpose', async () => {
      const s = await make();
      expect(await code(() => s.put(ONE, 'unite_connection', ''))).toBe('invalid');
      expect(await code(() => s.put(ONE, 'Not A Purpose', 'v'))).toBe('invalid');
      expect(await code(() => s.put(ONE, 'x/../y', 'v'))).toBe('invalid');
    });

    it('M12-06c: everything of one tenant goes, and nothing of another; a new value keeps the tenant; a repeat finds none', async () => {
      const s = await make();
      const one = [await s.put(ONE, 'unite_connection', 'a'), newSecretRef('webhook_key')] as const;
      await s.putAt(ONE, one[1], 'b');
      const two = await s.put(TWO, 'unite_connection', 'c');
      await s.rotate(one[0], 'a2');
      await s.rotate(two, 'c2');
      expect(await s.removeAllOf(ONE)).toBe(2);
      for (const ref of one) expect(await isStored(s, ref)).toBe(false);
      expect(await s.reveal(two)).toBe('c2');
      expect(await s.removeAllOf(ONE)).toBe(0);
      expect(await s.reveal(two)).toBe('c2');
    });

    it('M12-06c: only a whole tenant id counts: the start of one, an empty one or a purpose in its place is refused', async () => {
      const s = await make();
      const ref = await s.put(ONE, 'unite_connection', 'kept');
      for (const bad of [
        '',
        ONE.slice(0, -1),
        ONE.slice(0, 8),
        `${ONE}0`,
        ONE.toUpperCase(),
        '%',
        'unite_connection',
      ]) {
        expect(await code(() => s.removeAllOf(bad)), bad).toBe('invalid');
        expect(await code(() => s.put(bad, 'unite_connection', 'v')), bad).toBe('invalid');
        expect(await code(() => s.putAt(bad, newSecretRef('webhook_key'), 'v')), bad).toBe('invalid');
      }
      expect(await s.reveal(ref)).toBe('kept');
    });
  });
}
