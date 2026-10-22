import { describe, expect, it } from 'vitest';
import { checkFiles } from '../tools/checks/repo-rules.ts';

describe('logging repository rules', () => {
  it('forbids console.* and direct pino use outside src/platform/log', () => {
    const files = [
      { path: 'src/modules/a/index.ts', text: "console.log('x');\nimport pino from 'pino';" },
      { path: 'src/platform/log/index.ts', text: "import pino from 'pino';\nconsole.error('ok here');" },
    ];
    const problems = checkFiles(files);
    expect(problems.some((p) => p.includes('[no-console]') && p.startsWith('src/modules/a'))).toBe(true);
    expect(problems.some((p) => p.includes('[pino-only-in-log]') && p.startsWith('src/modules/a'))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith('src/platform/log'))).toBe(false);
  });
});
