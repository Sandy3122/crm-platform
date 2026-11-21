// M4-05: the fields the Gallabox parser reads for inbound processing: the profile name, the provider user id of a sender
// with no phone number, and the click-to-WhatsApp referral. Pure functions: no database.
import { describe, expect, it } from 'vitest';
import { parseGallaboxInbound } from '../src/platform/messaging/index.ts';

const message = (over: { whatsapp?: Record<string, unknown>; contact?: unknown } = {}) => ({
  id: 'gb-msg-fields-1',
  accountId: 'acct-A',
  channelId: 'chan-A',
  channelType: 'whatsapp',
  whatsapp: { id: 'wamid.X', from: '971500000041', type: 'text', text: { body: 'hello' }, ...over.whatsapp },
  ...(over.contact === undefined ? {} : { contact: over.contact }),
});
const parsed = (body: unknown) => {
  const e = parseGallaboxInbound(body);
  if (e.kind !== 'message_received') throw new Error(`not a message: ${e.kind}`);
  return e;
};

describe('the profile name', () => {
  it('is the top-level contact.name, trimmed', () => {
    expect(parsed(message({ contact: { id: 'c1', name: '  Synthetic Person ' } })).profileName).toBe(
      'Synthetic Person',
    );
  });

  it('has control characters turned into spaces, so a name cannot carry a line break or an escape into the feed', () => {
    const n = parsed(message({ contact: { name: 'Line\nBreak\u0000Null\u001b[31mRed' } })).profileName;
    expect(n).toBeDefined();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(n).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it('is undefined when missing, empty, not a string, or over 200 characters (nothing is cut and guessed)', () => {
    for (const contact of [
      undefined,
      {},
      { name: '' },
      { name: '   ' },
      { name: 42 },
      { name: null },
      'text',
      [1],
      { name: 'x'.repeat(201) },
    ]) {
      expect(parsed(message({ contact })).profileName, JSON.stringify(contact)).toBeUndefined();
    }
    expect(parsed(message({ contact: { name: 'x'.repeat(200) } })).profileName).toHaveLength(200);
  });

  it('is not read from anywhere but the top-level contact object (a name inside whatsapp is ignored)', () => {
    expect(parsed(message({ whatsapp: { name: 'Wrong Place' } })).profileName).toBeUndefined();
  });
});

describe('the provider user id of a sender with no phone number', () => {
  it('is kept exactly as sent when it looks like an id, and only then', () => {
    const e = parsed(message({ whatsapp: { from: 'AE.1349abcXYZ_09:z-1' } }));
    expect(e.from).toBeUndefined();
    expect(e.providerUserId).toBe('AE.1349abcXYZ_09:z-1');
  });

  it('is undefined for a phone sender (digits, with or without a plus), so the two are never both set', () => {
    for (const from of ['971500000041', '+971500000041', '+971 500 000 041']) {
      const e = parsed(message({ whatsapp: { from } }));
      expect(e.from).toEqual({ kind: 'phone', digits: '971500000041' });
      expect(e.providerUserId).toBeUndefined();
    }
  });

  it('is undefined for a bare string of digits that is not a valid number (nothing is guessed), or an odd id', () => {
    for (const from of [
      '12345',
      '0000000',
      '1'.repeat(40),
      'has space',
      'a'.repeat(51),
      '<script>',
      'x/y',
      '',
      undefined,
      42,
    ]) {
      const e = parsed(message({ whatsapp: { from } }));
      expect(e.from, String(from)).toBeUndefined();
      expect(e.providerUserId, String(from)).toBeUndefined();
    }
  });
});

describe('the click-to-WhatsApp referral', () => {
  it('keeps only the named string fields, each capped, and drops everything else (media links, nested objects, unknown keys)', () => {
    const e = parsed(
      message({
        whatsapp: {
          referral: {
            source_id: 'ad-synthetic-1',
            source_type: 'ad',
            source_url: 'https://example.invalid/ad',
            headline: 'Dental check',
            body: 'Book now',
            media_type: 'image',
            ctwa_clid: 'clid-synthetic',
            image_url: 'https://cdn.example.invalid/pic.jpg',
            thumbnail_url: 'https://cdn.example.invalid/t.jpg',
            extra: { nested: true },
            __proto__: { polluted: true },
          },
        },
      }),
    );
    expect(e.referral).toEqual({
      source_id: 'ad-synthetic-1',
      source_type: 'ad',
      source_url: 'https://example.invalid/ad',
      headline: 'Dental check',
      body: 'Book now',
      media_type: 'image',
      ctwa_clid: 'clid-synthetic',
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('is undefined when absent, not an object, or when no named field is a usable string', () => {
    for (const referral of [
      undefined,
      null,
      'ad',
      7,
      [],
      {},
      { image_url: 'https://x.example.invalid/a.jpg' },
      { source_id: 5 },
      { headline: '' },
    ]) {
      expect(parsed(message({ whatsapp: { referral } })).referral, JSON.stringify(referral)).toBeUndefined();
    }
  });

  it('drops a field over its cap instead of cutting it', () => {
    const e = parsed(message({ whatsapp: { referral: { source_id: 'x'.repeat(256), headline: 'ok' } } }));
    expect(e.referral).toEqual({ headline: 'ok' });
  });

  it('is not read from the top level of the body (only whatsapp.referral counts)', () => {
    const body = { ...message(), referral: { source_id: 'ad-1' } };
    expect(parsed(body).referral).toBeUndefined();
  });
});
