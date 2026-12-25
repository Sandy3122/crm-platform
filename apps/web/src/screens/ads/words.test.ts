// The consent lines on the Websites page are the lines of the runbook, word for word (a business is told to paste them).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONSENT_LINE } from './words';

describe('the consent lines', () => {
  it('equal the first code block of section 3 of the runbook, without its comments', () => {
    const runbook = readFileSync(
      new URL('../../../../../docs/runbooks/website-tracking.md', import.meta.url),
      'utf8',
    );
    const section = runbook.slice(runbook.indexOf('## 3. Waiting for consent'));
    const block = /```js\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
    const code = block
      .split('\n')
      .filter((l) => l.trim() !== '' && !l.trim().startsWith('//'))
      .join('\n');
    expect(CONSENT_LINE).toBe(code);
  });
});
