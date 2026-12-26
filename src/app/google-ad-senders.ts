// Google joined to the sender (M16-14b part 2; plan m16-14b2 outline point 1), as `metaAdSenders` (ad-results.ts) does for Meta.
//
// One Google adapter per business, made on first use. Its account is read in THAT business only (the work item's tenant, given by the
// engine), from the active row of the turn's connection: the account number, the manager account and the secret reference of the
// same row. ONE pace (`GooglePace`) and ONE token source (`GoogleTokens`, memory only) for the whole process, shared by every business.
// The sign-in client is a parameter (14a part 2 builds the one client of the process: `googleOAuthClientOf(config, clock)`); without
// it there is no Google sender and results wait. Production only: the adapter refuses Google's address outside production, and
// `testSeams` (tests only) points it at a local fake.
import { adConnectionAccount, type OpenAdSender } from '../modules/adresult/index.ts';
import type { GoogleOAuthClient } from '../platform/adresults/google-oauth.ts';
import {
  type AdPlatform,
  type AdResultSender,
  createGoogleSender,
  type GoogleAccount,
  GooglePace,
  type GoogleTestSeams,
} from '../platform/adresults/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { googleOAuthClientOf, metaAdSenders } from './ad-results.ts';
import { GoogleTokens } from './google-tokens.ts';

export function googleAdSenders(d: {
  db: Pick<Database, 'withTenant'>;
  clock: Clock;
  pace: GooglePace;
  tokens: Pick<GoogleTokens, 'get' | 'drop'>;
  testSeams?: GoogleTestSeams | undefined;
}): OpenAdSender {
  const made = new Map<string, AdResultSender>();
  return ({ tenantId, platform }: { tenantId: string; platform: AdPlatform }) => {
    if (platform !== 'google') return undefined;
    const kept = made.get(tenantId);
    if (kept) return kept;
    const s: AdResultSender = createGoogleSender({
      clock: d.clock,
      pace: d.pace,
      account: (connectionId) =>
        d.db.withTenant(tenantId, async (tx): Promise<GoogleAccount | undefined> => {
          const a = await adConnectionAccount(tx, 'google', connectionId);
          // the connection is gone (or never was this business's): the kept adapter goes too, the next turn makes a new one
          if (!a) {
            if (made.get(tenantId) === s) made.delete(tenantId);
            d.tokens.drop(connectionId);
            return undefined;
          }
          d.tokens.drop(connectionId, a.secretRef); // a token of an older reference of this row is never used again
          return { customerId: a.accountId, loginCustomerId: a.loginAccountId, secretRef: a.secretRef };
        }),
      accessToken: (connection) => d.tokens.get({ ...connection, tenantId }),
      ...(d.testSeams ? { testSeams: d.testSeams } : {}),
    });
    made.set(tenantId, s);
    return s;
  };
}

/**
 * THE one condition for Google: the worker holds a Google sender exactly when it is true, and the page says "sending available"
 * (compose.ts) from the same call, so the two can never differ. Production, a secret store and the sign-in client
 * (`googleOAuthClientOf(config, clock)`, undefined without `CRM_GOOGLE_OAUTH_*` or the public address).
 */
export function googleSendingOn(d: {
  production: boolean;
  secrets: SecretStore | undefined;
  oauth: Pick<GoogleOAuthClient, 'refresh'> | undefined;
}): boolean {
  return d.production && d.secrets !== undefined && d.oauth !== undefined;
}

/** The worker's Google sender when `googleSendingOn`; one pace and one token source for the process. */
export function googleSendersOf(d: {
  db: Pick<Database, 'withTenant'>;
  production: boolean;
  secrets: SecretStore | undefined;
  clock: Clock;
  oauth: Pick<GoogleOAuthClient, 'refresh'> | undefined;
}): OpenAdSender | undefined {
  const { oauth, secrets } = d;
  if (!googleSendingOn(d) || !oauth || !secrets) return undefined;
  const tokens = new GoogleTokens({ refresh: (source) => oauth.refresh(source), secrets, clock: d.clock });
  return googleAdSenders({ db: d.db, clock: d.clock, pace: new GooglePace(), tokens });
}

/**
 * The real senders of the worker (worker.ts): none outside production or without a secret store; in production Meta, and Google
 * when `googleSendingOn` holds for the sign-in client of this configuration (`googleOAuthClientOf`), the one the page asks too.
 */
export function workerAdSenders(d: {
  config: Parameters<typeof googleOAuthClientOf>[0] & { production?: boolean | undefined };
  db: Pick<Database, 'withTenant'>;
  secrets: SecretStore | undefined;
  clock: Clock;
}): { meta: OpenAdSender; google: OpenAdSender | undefined } | undefined {
  const { config, db, secrets, clock } = d;
  if (!config.production || !secrets) return undefined;
  return {
    meta: metaAdSenders({ db, secrets, clock }),
    google: googleSendersOf({
      db,
      production: true,
      secrets,
      clock,
      oauth: googleOAuthClientOf(config, clock),
    }),
  };
}
