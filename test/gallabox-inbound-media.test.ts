// M15-WA-M (owner, 2027-01-01): a WhatsApp message that is not text (photo, voice note, video, file, sticker, location,
// contact card, a button or list reply) is read as a message with what a chat line needs: its kind, its caption and a
// file's name. Never a media link, id or hash. Anything truly unknown is still parked as `unsupported_type`.
// The shapes are Meta's message objects (Gallabox's `whatsapp` object follows them; Gallabox documents no inbound media
// example, docs/build/TASKS-M15.md M15-WA-M). Pure functions, synthetic data only.
import { describe, expect, it } from 'vitest';
import { parseGallaboxInbound } from '../src/platform/messaging/index.ts';

const LINK = 'https://media.synthetic.invalid/signed/abc?token=synthetic';
const received = (whatsapp: Record<string, unknown>) => ({
  id: 'gb-msg-media-1',
  accountId: 'acct-A',
  channelId: 'chan-A',
  channelType: 'whatsapp',
  whatsapp: { id: 'wamid.SYNTH', from: '971500000077', time: '2027-01-01T08:00:00.000Z', ...whatsapp },
  contact: { id: 'c1', name: 'Synthetic Sender' },
});
const parsed = (whatsapp: Record<string, unknown>) => {
  const e = parseGallaboxInbound(received(whatsapp));
  if (e.kind !== 'message_received') throw new Error(`not a message: ${e.kind}`);
  // the media link, id and hash never reach the event
  const all = JSON.stringify(e);
  for (const kept of [LINK, 'media-id-synth', 'sha-synth']) expect(all).not.toContain(kept);
  return e;
};
const media = (extra: Record<string, unknown> = {}) => ({
  id: 'media-id-synth',
  mime_type: 'application/octet-stream',
  sha256: 'sha-synth',
  url: LINK,
  ...extra,
});

describe('photos and videos', () => {
  it('are messages with their caption; without one, the kind alone', () => {
    const photo = parsed({ type: 'image', image: media({ caption: 'Synthetic caption' }) });
    expect(photo.content).toEqual({ kind: 'image', caption: 'Synthetic caption' });
    expect(photo.text, 'a caption is not a keyword or a tap code').toBeUndefined();
    expect(parsed({ type: 'image', image: media() }).content).toEqual({ kind: 'image' });
    expect(parsed({ type: 'image', image: media({ caption: '   ' }) }).content).toEqual({ kind: 'image' });
    expect(parsed({ type: 'video', video: media({ caption: 'Synthetic clip' }) }).content).toEqual({
      kind: 'video',
      caption: 'Synthetic clip',
    });
    // a body with no media object at all is still the message it says it is
    expect(parsed({ type: 'video' }).content).toEqual({ kind: 'video' });
  });
});

describe('voice notes and audio', () => {
  it('is a voice note when `voice` is true, audio otherwise', () => {
    expect(parsed({ type: 'audio', audio: media({ voice: true }) }).content).toEqual({ kind: 'voice' });
    expect(parsed({ type: 'audio', audio: media({ voice: false }) }).content).toEqual({ kind: 'audio' });
    expect(parsed({ type: 'audio', audio: media() }).content).toEqual({ kind: 'audio' });
  });
});

describe('files', () => {
  it('carry the file name (Meta `filename`, or `fileName`) and the caption', () => {
    expect(
      parsed({ type: 'document', document: media({ filename: 'synthetic-report.pdf', caption: 'See this' }) })
        .content,
    ).toEqual({ kind: 'document', caption: 'See this', fileName: 'synthetic-report.pdf' });
    expect(parsed({ type: 'document', document: media({ fileName: 'other.pdf' }) }).content).toEqual({
      kind: 'document',
      fileName: 'other.pdf',
    });
  });

  it('clean the file name like a profile name: no control or hiding characters, no leading formula sign, capped', () => {
    expect(
      parsed({ type: 'document', document: media({ filename: '=cmd\u202e\nfdp.exe' }) }).content?.fileName,
    ).toBe('cmd fdp.exe');
    expect(parsed({ type: 'document', document: media({ filename: 'x'.repeat(256) }) }).content).toEqual({
      kind: 'document',
    });
    expect(parsed({ type: 'document', document: media({ filename: 42 }) }).content).toEqual({
      kind: 'document',
    });
  });
});

describe('stickers, locations and contact cards', () => {
  it('are messages of their kind; nothing of the place or the card is read', () => {
    expect(parsed({ type: 'sticker', sticker: media({ animated: true }) }).content).toEqual({
      kind: 'sticker',
    });
    const place = parsed({
      type: 'location',
      location: { latitude: 25.2, longitude: 55.27, name: 'Synthetic Place', address: 'Synthetic Street 1' },
    });
    expect(place.content).toEqual({ kind: 'location' });
    expect(JSON.stringify(place)).not.toContain('Synthetic Street');
    const card = parsed({
      type: 'contacts',
      contacts: [{ name: { formatted_name: 'Synthetic Card' }, phones: [{ phone: '+971500000088' }] }],
    });
    expect(card.content).toEqual({ kind: 'contacts' });
    expect(JSON.stringify(card)).not.toContain('971500000088');
  });
});

describe('button and list replies', () => {
  it('are replies: the label stays the keyword text and the payload the tap code, as before', () => {
    const tap = parsed({ type: 'button', button: { text: 'Stop promotions', payload: 'stop_1' } });
    expect(tap.content).toEqual({ kind: 'reply' });
    expect(tap.text).toBe('Stop promotions');
    expect(tap.replyPayload).toBe('stop_1');
    const list = parsed({
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: 'opt_2', title: 'Tuesday' } },
    });
    expect(list.content).toEqual({ kind: 'reply' });
    expect(list.text).toBe('Tuesday');
  });

  it('a text message has no content kind', () => {
    expect(parsed({ type: 'text', text: { body: 'hello' } }).content).toBeUndefined();
  });
});

describe('what is truly unknown is still parked', () => {
  it('a reaction, an unsupported (edited, poll) message, an order, a system notice or no type: `unsupported_type`', () => {
    for (const whatsapp of [
      { type: 'reaction', reaction: { message_id: 'wamid.OTHER', emoji: 'x' } },
      { type: 'unsupported', unsupported: { type: 'edit' } },
      { type: 'order', order: { catalog_id: '1' } },
      { type: 'system', system: { body: 'changed number' } },
      { type: 'gif' },
      { type: 42 },
      {},
    ]) {
      expect(parseGallaboxInbound(received(whatsapp)), JSON.stringify(whatsapp)).toEqual({
        kind: 'unrecognised',
        reason: 'unsupported_type',
      });
    }
  });
});
