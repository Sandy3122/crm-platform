// Once per test run: roles, a template database migrated from empty with the committed migrations
// plus current.sql, and the structural catalog check on it (a failure stops the run).
import { readFileSync, rmSync } from 'node:fs';
import pg from 'pg';
import { checkCatalog } from '../../tools/checks/db-catalog.ts';
import { bootstrapRoles, createDatabase } from '../../tools/db/bootstrap.ts';
import { bootstrapSettings } from '../../tools/db/settings.ts';
import { DB_PASSWORD, ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from './env.ts';
import { takeUnannounced } from './network-guard.ts';
import { CAPTURE_DIR } from './telemetry-capture.ts';

/**
 * One migration as graphile-migrate runs it: in a transaction, unless it says `--! no-transaction` on a line of its own (one
 * statement that cannot run in one, such as `create index concurrently`, 000087).
 */
async function apply(owner: pg.Client, text: string): Promise<void> {
  if (/^--! no-transaction\s*$/m.test(text)) {
    await owner.query(text);
    return;
  }
  await owner.query('begin');
  await owner.query(text);
  await owner.query('commit');
}

export default async function setup(): Promise<() => void> {
  rmSync(CAPTURE_DIR, { recursive: true, force: true }); // the privacy scan reads only this run's output
  await bootstrapRoles(
    bootstrapSettings(
      { ...process.env, ROOT_DATABASE_URL, CRM_DB_PASSWORD: DB_PASSWORD },
      { developmentCommand: true },
    ),
  );
  await createDatabase(ROOT_DATABASE_URL, TEMPLATE_DB);

  // Apply committed migrations in order, then current.sql (work in progress), as the owner role.
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../../migrations/', import.meta.url);
  const committed = readdirSync(new URL('committed/', dir))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const owner = new pg.Client({ connectionString: urlFor(TEMPLATE_DB, 'crm_owner') });
  await owner.connect();
  try {
    for (const f of committed) await apply(owner, readFileSync(new URL(`committed/${f}`, dir), 'utf8'));
    const current = readFileSync(new URL('current.sql', dir), 'utf8');
    if (current.replace(/--.*$/gm, '').trim()) await apply(owner, current);
  } finally {
    await owner.end();
  }

  const problems = await checkCatalog(urlFor(TEMPLATE_DB, 'postgres'));
  if (problems.length) throw new Error(`catalog check failed on the test template:\n${problems.join('\n')}`);

  // at the end of the run: a program may have swallowed a refusal, and its test stayed green
  return () => {
    const refused = takeUnannounced();
    if (refused.length)
      throw new Error(
        `tests tried to reach the outside (test/support/network-guard.ts):\n${refused.join('\n')}`,
      );
  };
}
