// M15-IX group B, IX-10 (isolation review L4): every type staff may send must start as that type (its magic bytes), so a page
// cannot be passed off as a photo, a sound or a document; a text file has no NUL byte and is valid UTF-8. One table, no database.
// Synthetic bytes only.
import { describe, expect, it } from 'vitest';
import { startsAsType } from '../src/modules/conversation/index.ts';

const b = (...parts: (string | number[])[]) =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const HTML = b('<html><body>not a file</body></html>');
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP = [0x50, 0x4b, 0x03, 0x04];

const CASES: [type: string, good: Buffer[], bad: Buffer[]][] = [
  ['image/jpeg', [b([0xff, 0xd8, 0xff, 0xe0], 'x')], [HTML, b([0xff, 0xd8])]],
  ['image/png', [b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'x')], [HTML]],
  ['application/pdf', [b('%PDF-1.7 x')], [HTML, b('%PD')]],
  ['video/mp4', [b([0, 0, 0, 0x20], 'ftypisom')], [HTML, b('ftypisom')]],
  ['video/3gpp', [b([0, 0, 0, 0x14], 'ftyp3gp4')], [HTML]],
  ['audio/mp4', [b([0, 0, 0, 0x1c], 'ftypM4A ')], [HTML]],
  ['audio/ogg', [b('OggS', [0, 2])], [HTML]],
  ['audio/mpeg', [b('ID3', [4, 0]), b([0xff, 0xfb, 0x90, 0x64])], [HTML, b([0xff, 0x1b])]],
  ['audio/amr', [b('#!AMR\n')], [HTML]],
  ['audio/aac', [b([0xff, 0xf1, 0x50]), b([0xff, 0xf9, 0x50])], [HTML, b([0xff, 0xfb, 0x90])]],
  ['application/msword', [b(OLE, 'x')], [HTML, b(ZIP)]],
  ['application/vnd.ms-excel', [b(OLE)], [HTML]],
  ['application/vnd.ms-powerpoint', [b(OLE)], [HTML]],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', [b(ZIP, 'x')], [HTML, b(OLE)]],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', [b(ZIP)], [HTML]],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', [b(ZIP)], [HTML]],
  [
    'text/plain',
    [Buffer.from('Synthetic note, line one\nline two: ümlaut and ✓\n', 'utf8')],
    [b('text', [0], 'with a NUL'), b([0xc3, 0x28])],
  ],
];

describe('an upload starts as its type', () => {
  it.each(CASES)('%s', (type, good, bad) => {
    for (const g of good) expect(startsAsType(type, g), g.toString('hex')).toBe(true);
    for (const x of bad) expect(startsAsType(type, x), x.toString('hex')).toBe(false);
  });

  it('a type that is not allowed never passes', () => {
    expect(startsAsType('text/html', HTML)).toBe(false);
    expect(startsAsType('image/svg+xml', b('<svg/>'))).toBe(false);
  });
});
