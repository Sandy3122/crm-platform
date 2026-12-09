// Seeds the development database with two synthetic tenants (UAE and India):  npm run seed:dev
// Needs the dev sign-in settings from `npm run setup:dev` (the seed and the API must share the same keys).
// Development only: it runs only when NODE_ENV is development or test (`npm run seed:dev` sets it), and only against a
// database on this machine (tools/dev/seed-guard.ts).
import { systemClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { DEMO_MARKETS, SEED_PERMISSIONS, SEED_STAFF_ROLE, seedAllDemos } from './dev/seed.ts';
import { assertLocalDatabase, databaseUrlOf } from './dev/seed-guard.ts';
import { DOCTOR_RESOURCE, SEED_DOCTOR_PERMISSIONS } from './dev/seed-scheduling.ts';

if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  console.error(
    'seed:dev is for development databases only: run it with `npm run seed:dev` (it sets NODE_ENV=development).',
  );
  process.exit(1);
}
const config = loadConfig();
// NODE_ENV is not enough: the host itself must be on this machine, checked before any connection is opened
try {
  assertLocalDatabase(databaseUrlOf(config.db));
} catch (e) {
  console.error(e instanceof Error ? e.message : 'seed:dev is for a local database only.');
  process.exit(1);
}
if (!config.identity) {
  console.error('The sign-in keys are missing from .env.local. Run:  npm run setup:dev');
  process.exit(1);
}
const db = new Database(config.db);
try {
  const results = await seedAllDemos({ db, clock: systemClock, keys: config.identity });
  for (const result of results) {
    const market = DEMO_MARKETS.find((m) => m.key === result.market);
    if (!market) continue;
    if (!result.seeded) {
      console.log(
        `The ${market.countryCode} demo tenant is already there; its records were left alone. (If an earlier run stopped half-way, reset the dev database and run it again.)`,
      );
    } else {
      console.log(`Seeded the ${market.countryCode} synthetic tenant "${market.tenantName}":`);
      for (const [name, n] of Object.entries(result.counts)) console.log(`  ${n} ${name}`);
    }
    if (!result.staffRoleFound)
      console.log(`  The role "${SEED_STAFF_ROLE}" is gone or renamed; its permissions were not topped up.`);
    if (result.permissionsAdded > 0)
      console.log(`  ${result.permissionsAdded} permissions added to the seeded people's roles`);
    const added = Object.entries(result.scheduling.counts);
    if (added.length === 0) console.log('  Scheduling demo: already there; nothing changed.');
    else {
      console.log('  Scheduling demo added:');
      for (const [name, n] of added) console.log(`    ${n} ${name}`);
    }
    if (!result.scheduling.firstListed)
      console.log(
        '  The Location listed first keeps its bookings in an external system, so the calendar opens there; pick the Scheduling demo Location in the calendar.',
      );
    const doctor = Object.entries(result.doctor.counts);
    if (doctor.length === 0) console.log('  Doctor persona: already there; nothing changed.');
    else {
      console.log('  Doctor persona added:');
      for (const [name, n] of doctor) console.log(`    ${n} ${name}`);
    }
    if (!result.doctor.resourceId)
      console.log(
        `  "${DOCTOR_RESOURCE}" is gone, renamed or linked to someone else; the doctor treats nobody yet.`,
      );
    console.log(
      result.conversations.added > 0
        ? `  Inbox demo: ${result.conversations.added} conversation(s) added.`
        : '  Inbox demo: already there; nothing changed.',
    );
  }
  console.log(`
Sign in on the dev web app as one of these (each belongs to one tenant, so the two countries never mix):
${DEMO_MARKETS.map((m) => `  ${m.countryCode}: ${m.staffEmail} (front desk), ${m.adminEmail} (admin), ${m.doctorEmail} (doctor)`).join('\n')}
  1. npm run dev:api   (the API; set CRM_HTTP_PORT if port 3000 is taken, and CRM_API_ORIGIN for the web app)
  2. npm run dev -w apps/web
  3. Ask for a code on the sign-in page; it is written to ${config.devMailFile ?? '(set CRM_DEV_MAIL_FILE)'} (never e-mailed).
The front-desk person holds ${SEED_PERMISSIONS.length} permissions: view and manage for the five record types, view Locations,
Scheduling (settings, bookings, overbooking) and reports. The admin person holds the Tenant admin role. The doctor holds
${SEED_DOCTOR_PERMISSIONS.join(', ')} in the treating scope (only the patients booked on "${DOCTOR_RESOURCE}", which is
linked to them) break_glass.use and locations.view, to open one other patient with a reason (audited). Only the Contact routes know the
treating scope today: the bookings, Scheduling and leads routes stay closed to the doctor (fail closed).`);
} finally {
  await db.close();
}
