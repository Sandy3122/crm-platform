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

  it('client code may not read process.env except through its config file', () => {
    const files = [
      { path: 'apps/web/src/pages/today.tsx', text: 'const x = process.env.NODE_ENV;' },
      { path: 'apps/web/src/config.ts', text: 'const y = process.env.X;' },
      { path: 'apps/web/src/pages/ok.tsx', text: 'const z = import.meta.env.MODE;' },
    ];
    const problems = checkFiles(files);
    expect(
      problems.some(
        (p) => p.includes('[no-process-env-in-client]') && p.startsWith('apps/web/src/pages/today'),
      ),
    ).toBe(true);
    expect(problems.some((p) => p.startsWith('apps/web/src/config.ts'))).toBe(false);
    expect(problems.some((p) => p.startsWith('apps/web/src/pages/ok'))).toBe(false);
  });
});
