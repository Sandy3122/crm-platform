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

  it('client code may not read process.env; it uses import.meta.env', () => {
    const files = [
      { path: 'apps/web/src/pages/today.tsx', text: 'const x = process.env.NODE_ENV;' },
      { path: 'apps/web/src/pages/ok.tsx', text: 'const z = import.meta.env.MODE;' },
    ];
    const problems = checkFiles(files);
    expect(
      problems.some(
        (p) => p.includes('[no-process-env-in-client]') && p.startsWith('apps/web/src/pages/today'),
      ),
    ).toBe(true);
    expect(problems.some((p) => p.startsWith('apps/web/src/pages/ok'))).toBe(false);
    // the message names no file that does not exist (05f §7.1 #20)
    expect(problems.join('\n')).not.toContain('config.ts');
  });

  it('the operator console keeps nothing in browser storage but its display choices (PADR-102 point 8)', () => {
    const files = [
      { path: 'apps/ops/src/pages/sign-in.tsx', text: "sessionStorage.setItem('k', v);" },
      { path: 'apps/ops/src/session/store.ts', text: "localStorage.setItem('me', json);" },
      { path: 'apps/ops/src/lib/i18n.ts', text: 'localStorage.setItem(LOCALE_KEY, locale);' },
      { path: 'apps/ops/src/api/client.ts', text: 'const x = process.env.NODE_ENV;' },
      // the staff UI's shared kit ships in the console's bundle too; its theme choice and the CRM's own i18n may store
      { path: 'apps/web/src/components/patterns/states.tsx', text: "sessionStorage.setItem('k', v);" },
      { path: 'apps/web/src/lib/theme.ts', text: 'localStorage.setItem(THEME_KEY, theme);' },
      { path: 'apps/web/src/lib/i18n.ts', text: "localStorage.getItem('crm-locale');" },
      { path: 'apps/web/src/screens/home.tsx', text: "localStorage.getItem('x');" },
    ];
    const problems = checkFiles(files);
    const hits = (rule: string) =>
      problems.filter((p) => p.includes(`[${rule}]`)).map((p) => p.split(':')[0]);
    expect(hits('ops-storage-only-display-choices')).toEqual([
      'apps/ops/src/pages/sign-in.tsx',
      'apps/ops/src/session/store.ts',
      'apps/web/src/components/patterns/states.tsx',
    ]);
    expect(hits('no-process-env-in-client')).toEqual(['apps/ops/src/api/client.ts']);
  });

  it('occupancy rows are written only through the one locking writer (A8)', () => {
    const writes = [
      'await sql`insert into platform.resource_occupancy (id) values (1)`.execute(tx.db);',
      'await sql`UPDATE platform.resource_occupancy SET active = false`.execute(tx.db);',
      'await sql`delete from "platform"."resource_occupancy" where id = 1`.execute(tx.db);',
      "await tx.db.insertInto('platform.resource_occupancy').values(row).execute();",
      "await tx.db.updateTable('platform.resource_occupancy').set({ active: false }).execute();",
      "await tx.db.deleteFrom('platform.resource_occupancy').execute();",
      'await sql`update only platform.resource_occupancy set active = false`.execute(tx.db);',
    ];
    for (const text of writes) {
      const outside = checkFiles([{ path: 'src/platform/booking/commands.ts', text }]);
      expect(
        outside.some((p) => p.includes('[occupancy-only-through-writer]')),
        text,
      ).toBe(true);
      expect(checkFiles([{ path: 'src/platform/booking/occupancy.ts', text }])).toEqual([]);
    }
    // reading the table elsewhere stays allowed
    const read = "await tx.db.selectFrom('platform.resource_occupancy').selectAll().execute();";
    expect(checkFiles([{ path: 'src/modules/reports/index.ts', text: read }])).toEqual([]);
    // look-alikes are not flagged: another table, a locking read, a join from the table
    for (const ok of [
      'await sql`insert into platform.resource_occupancy_history (id) values (1)`.execute(tx.db);',
      'await sql`select id from platform.resource_occupancy where id = 1 for update`.execute(tx.db);',
      'await sql`update booking.slot set x = 1 from platform.resource_occupancy o where o.id = 1`.execute(tx.db);',
    ]) {
      expect(checkFiles([{ path: 'src/modules/reports/index.ts', text: ok }])).toEqual([]);
    }
  });

  it('a crm_connector transaction opens only in the two connection commands and the db helper', () => {
    const text = 'await db.withConnector(tenantId, async (tx) => connect(tx));';
    for (const allowed of [
      'src/platform/db/index.ts',
      'src/platform/messaging/connection.ts',
      'src/platform/leadads/connection.ts',
    ])
      expect(checkFiles([{ path: allowed, text }]), allowed).toEqual([]);
    // any other file is refused, including look-alike paths next to the allowed ones
    for (const refused of [
      'src/modules/integration/routes.ts',
      'src/platform/leadads/sweep.ts',
      'src/platform/leadads/connection-helpers.ts',
      'src/platform/messaging/connection.test.ts',
    ])
      expect(
        checkFiles([{ path: refused, text }]).some((p) => p.includes('[connector-only-in-connection-setup]')),
        refused,
      ).toBe(true);
  });

  it('a checked provisioning write (the one nested transaction) opens only in the bundle write and the db helper', () => {
    const text = 'await db.withProvisionerChecked(tenantId, key, check, write);';
    for (const allowed of ['src/platform/db/index.ts', 'src/platform/tenancy/billing.ts'])
      expect(checkFiles([{ path: allowed, text }]), allowed).toEqual([]);
    for (const refused of ['src/platform/billing/admin.ts', 'src/platform/tenancy/billing-helpers.ts'])
      expect(
        checkFiles([{ path: refused, text }]).some((p) =>
          p.includes('[provisioner-checked-only-in-billing]'),
        ),
        refused,
      ).toBe(true);
  });
});
