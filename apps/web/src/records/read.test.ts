// M1-18c1: reading one record also gives its ETag, the version the next edit sends as If-Match.
// Plain node: relative imports only (the vitest config has no "@/" alias).
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import { readRecord } from './read';

const ID = '01900000-0000-7000-8000-c00000000001';

function answer(init: {
  status?: number;
  etag?: string | null;
  body?: unknown;
  url?: string;
  redirected?: boolean;
}) {
  const headers = new Headers();
  if (init.etag) headers.set('etag', init.etag);
  const response = new Response(JSON.stringify(init.body ?? {}), { status: init.status ?? 200, headers });
  Object.defineProperty(response, 'redirected', { value: init.redirected ?? false });
  Object.defineProperty(response, 'url', {
    value: init.url ?? `https://crm.example.invalid/v1/contacts/${ID}`,
  });
  return { data: init.body, response };
}

describe('readRecord', () => {
  it('returns the record with the ETag the server sent', async () => {
    const read = await readRecord('contacts', ID, async () => answer({ etag: '"3"', body: { id: ID } }));
    expect(read.record).toEqual({ id: ID });
    expect(read.etag).toBe('"3"');
    expect(read.survivorId).toBeNull();
  });

  it('an answer with no ETag gives null, never an invented one', async () => {
    const read = await readRecord('contacts', ID, async () => answer({ body: { id: ID } }));
    expect(read.etag).toBeNull();
  });

  it('keeps the survivor id of a merged record', async () => {
    const survivor = '01900000-0000-7000-8000-c00000000002';
    const read = await readRecord('contacts', ID, async () =>
      answer({
        etag: '"7"',
        body: { id: survivor },
        redirected: true,
        url: `https://crm.example.invalid/v1/contacts/${survivor}`,
      }),
    );
    expect(read.survivorId).toBe(survivor);
    expect(read.etag).toBe('"7"');
  });

  it('a refused read throws the ApiError, so the screen shows its state', async () => {
    const failed = readRecord('contacts', ID, async () => ({
      error: { code: 'not_found' },
      response: new Response('{}', { status: 404 }),
    }));
    await expect(failed).rejects.toBeInstanceOf(ApiError);
  });
});
