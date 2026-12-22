// Operator command (M11-06, PADR-097 point 1): record one bundle purchase for a tenant and issue its invoice record (the
// manual payment adapter). Not an HTTP route; run on an operations host with the API's database settings. A thin command
// line over recordBundle (src/platform/billing/admin.ts), which makes every check and writes the bundle, the invoice and
// one audit row in one transaction.
//
//   npm run ops:record-bundle -- --tenant <uuid> --term 3|6|12 --starts yyyy-mm-dd --amount-minor <integer>
//       --currency AED [--paid] [--replaces <bundle uuid>] --operator <handle> --ticket <ref>
//       a dry run: checks everything and prints the bundle and invoice it would write; changes nothing
//   ... --confirm
//       writes the bundle, its invoice record (number from the one platform sequence) and one audit row
//
//   npm run ops:record-bundle -- pay --tenant <uuid> --bundle <bundle uuid> --operator <handle> --ticket <ref> [--confirm]
//       the payment of a bundle recorded unpaid: one payment row and one audit row (billing.payment_recorded); the
//       invoice is not re-issued. Refused for a replaced or already paid bundle, or another tenant's.
//
// A correction (term, dates or amount) is a new entry: give --replaces with the bundle it corrects (its invoice is
// replaced too; nothing is updated or deleted). A bundle whose dates overlap a current bundle is refused, except the
// correction of that bundle. A tenant that is leaving or gone is refused (unknown_tenant), dry run included.
// The amount is what was agreed (integer minor units, e.g. fils or paise); prices are never in the repository. No card
// data, ever. Handle and ticket are short codes (letters, digits, . _ : -), never a name or an e-mail address.
// Exit codes: 0 done (or dry run); 2 refused (nothing changed).
// To practise on a developer machine: NODE_ENV=development node --env-file=.env.local tools/ops/record-bundle.ts ...
import { parseArgs } from 'node:util';
import { RecordBundleRefused, recordBundle, recordBundlePayment } from '../../src/platform/billing/admin.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { isUuid } from '../../src/platform/ids.ts';

const USAGE =
  'usage: node tools/ops/record-bundle.ts [pay --tenant <uuid> --bundle <uuid> --operator <handle> --ticket <ref> [--confirm]] | --tenant <uuid> --term 3|6|12 --starts yyyy-mm-dd --amount-minor <integer> --currency <ISO 4217> [--paid] [--replaces <bundle uuid>] --operator <handle> --ticket <ticket ref> [--confirm]';
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

let positionals: string[] = [];
let args: {
  tenant?: string;
  bundle?: string;
  term?: string;
  starts?: string;
  'amount-minor'?: string;
  currency?: string;
  paid?: boolean;
  replaces?: string;
  operator?: string;
  ticket?: string;
  confirm?: boolean;
};
try {
  ({ values: args, positionals } = parseArgs({
    options: {
      tenant: { type: 'string' },
      bundle: { type: 'string' },
      term: { type: 'string' },
      starts: { type: 'string' },
      'amount-minor': { type: 'string' },
      currency: { type: 'string' },
      paid: { type: 'boolean', default: false },
      replaces: { type: 'string' },
      operator: { type: 'string' },
      ticket: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  }));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable arguments');
}
const pay = positionals[0] === 'pay';
if (positionals.length > (pay ? 1 : 0)) fail(`unknown command "${positionals.join(' ')}"`);
if (!args.tenant || !isUuid(args.tenant)) fail('--tenant is required (the tenant id, a uuid)');
if (!args.operator) fail('--operator is required (your operator handle, not your name)');
if (!args.ticket) fail('--ticket is required (the support ticket that asked for this)');
if (!CODE.test(args.operator) || !CODE.test(args.ticket))
  fail('--operator and --ticket must be short codes (letters, digits, . _ : -)');
if (pay) {
  if (!args.bundle || !isUuid(args.bundle)) fail('pay: --bundle is required (the bundle id, a uuid)');
} else {
  if (!args.term || !/^(3|6|12)$/.test(args.term)) fail('--term is required: 3, 6 or 12 (months)');
  if (!args.starts || !/^\d{4}-\d{2}-\d{2}$/.test(args.starts)) fail('--starts is required (yyyy-mm-dd)');
  if (!args['amount-minor'] || !/^\d{1,15}$/.test(args['amount-minor']))
    fail('--amount-minor is required (a whole number of minor units, for example fils)');
  if (!args.currency || !/^[A-Z]{3}$/.test(args.currency))
    fail('--currency is required (ISO 4217, e.g. AED)');
  if (args.replaces !== undefined && !isUuid(args.replaces)) fail('--replaces must be a bundle id (a uuid)');
}

// the database settings come only from the environment it is given (the API's), never from a local file
const db = new Database(loadConfig().db);
const actor = { operator: args.operator as string, ticket: args.ticket as string };
try {
  if (pay) {
    const r = await recordBundlePayment(db, {
      tenantId: args.tenant as string,
      bundleId: args.bundle as string,
      actor,
      confirm: args.confirm === true,
    });
    if (r.applied)
      console.log(
        `Done: payment of bundle ${r.bundleId} recorded. Audit row: action billing.payment_recorded.`,
      );
    else
      console.log(
        `Dry run: bundle ${r.bundleId} can be marked paid. Nothing changed. Run again with --confirm to write.`,
      );
  } else {
    const r = await recordBundle(db, {
      tenantId: args.tenant as string,
      termMonths: Number(args.term),
      startsOn: args.starts as string,
      amountMinor: Number(args['amount-minor']),
      currency: args.currency as string,
      paid: args.paid === true,
      replacesBundleId: args.replaces,
      actor,
      confirm: args.confirm === true,
    });
    console.log(`term: ${r.termMonths} months, ${r.startsOn} to ${r.endsOn}, ${r.paymentState}`);
    // the invoice number, never the amount: an operator's terminal and its scrollback are not the place for it
    if (r.applied)
      console.log(
        `Done: bundle ${r.bundleId} recorded with invoice number ${r.invoiceNumber}. Audit row: action billing.bundle_recorded.`,
      );
    else console.log('Dry run: nothing changed. Run again with --confirm to write.');
  }
} catch (e) {
  if (e instanceof RecordBundleRefused) {
    console.error(`Refused (${e.code}). Nothing changed.`);
    process.exitCode = 2;
  } else throw e;
} finally {
  await db.close();
}
