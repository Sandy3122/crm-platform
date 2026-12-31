// The delivery record of system e-mails (M17-21, PADR-102): counts for the operator console and the exact-address lookup.
//  * `recordingMailer` wraps the process's one mailer: every send is noted (kind, result, an error code, the business when the
//    mail names one, and the keyed hash of the address) in memory and written in batches by a timer started with the process,
//    so a note is never written inside the caller's transaction (no nested transactions) and a slow database never slows a
//    mail. Never the address, the code, the link or any words of the mail. Rows older than 90 days are deleted by their own
//    hourly timer, in their own transaction (`pruneMailDeliveries`), never inside a batch write.
//  * Counts are per kind and per business, numbers only. A lookup takes ONE whole address, hashes it the same way and reads
//    that hash's last rows: no partial search, no list of addresses (the table has none to list).
//  * `bounced` is ready for a provider's bounce feed; none is connected yet, so it counts 0.
import { createHmac } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { isPlainAddress } from './address.ts';
import type { SystemMailKind } from './texts.ts';
import type { Mailer } from './types.ts';

export const MAIL_DELIVERY_KEEP_DAYS = 90;
const DAY_MS = 86_400_000;
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

/** The same normalisation as a sign-in address (NFKC, trimmed, lower case), then an HMAC in its own domain. */
export function mailAddressHash(hmacKey: Buffer, address: string): Buffer {
  const normalised = address.normalize('NFKC').trim().toLowerCase();
  return createHmac('sha256', hmacKey).update(`mail_delivery:${normalised}`).digest();
}

interface Note {
  at: Date;
  kind: SystemMailKind;
  result: 'sent' | 'failed';
  errorCode: string | null;
  businessId: string | null;
  addressHash: Buffer;
}

export interface MailDeliveryRecorder {
  /** the mailer to use everywhere: the inner one, with every send noted */
  readonly mailer: Mailer;
  /** writes the notes so far (the timer calls it; tests and shutdown call it directly). Never throws. */
  flush(): Promise<void>;
  /** stops the timer (after a last flush by the caller) */
  stop(): void;
}

/**
 * An error code of the mail sender (SmtpSendError's ETLS, EAUTH, ...) or the fixed word 'error'; never a message.
 * The one way to turn a failed send into a log or record field (M15-S4): it never reads the error's text.
 */
export function mailErrorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'error';
}

export function recordingMailer(
  inner: Mailer,
  deps: {
    db: Database;
    clock: Clock;
    hmacKey: Buffer;
    /** an event code when a batch could not be written (the notes of that batch are dropped) */
    onWriteFailure?: (code: string) => void;
    flushEveryMs?: number;
    /** the 90-day clean-up's period (default one hour) */
    pruneEveryMs?: number;
    maxBuffered?: number;
  },
): MailDeliveryRecorder {
  let notes: Note[] = [];
  const max = deps.maxBuffered ?? 10_000;
  const note = (kind: SystemMailKind, to: string, businessId: string | undefined, error?: unknown) => {
    if (notes.length >= max) return; // bounded: a dead database never grows the process without end
    notes.push({
      at: deps.clock.now(),
      kind,
      result: error === undefined ? 'sent' : 'failed',
      errorCode: error === undefined ? null : mailErrorCode(error),
      businessId: businessId !== undefined && isUuid(businessId) ? businessId : null,
      addressHash: mailAddressHash(deps.hmacKey, to),
    });
  };
  const wrap =
    <M extends { to: string; businessId?: string }>(
      kindOf: (m: M) => SystemMailKind,
      send: (m: M) => Promise<void>,
    ) =>
    async (m: M): Promise<void> => {
      try {
        await send(m);
      } catch (e) {
        note(kindOf(m), m.to, m.businessId, e);
        throw e;
      }
      note(kindOf(m), m.to, m.businessId);
    };
  const mailer: Mailer = {
    sendLoginCode: wrap(
      () => 'login_code',
      (m) => inner.sendLoginCode(m),
    ),
    sendSignupCode: wrap(
      () => 'signup_code',
      (m) => inner.sendSignupCode(m),
    ),
    sendInvite: wrap(
      () => 'invite',
      (m) => inner.sendInvite(m),
    ),
    sendSecondFactorChanged: wrap(
      () => 'second_factor_changed',
      (m) => inner.sendSecondFactorChanged(m),
    ),
    sendAdminNotice: wrap(
      (m) => m.kind,
      (m) => inner.sendAdminNotice(m),
    ),
    sendOperatorCode: wrap(
      () => 'operator_code',
      (m) => inner.sendOperatorCode(m),
    ),
    sendOperatorSignIn: wrap(
      () => 'operator_sign_in',
      (m) => inner.sendOperatorSignIn(m),
    ),
    sendTestMessage: wrap(
      () => 'test_message',
      (m) => inner.sendTestMessage(m),
    ),
    sendOperatorInvite: wrap(
      () => 'operator_invite',
      (m) => inner.sendOperatorInvite(m),
    ),
    sendOpsDecisionDue: wrap(
      () => 'ops_decision_due',
      (m) => inner.sendOpsDecisionDue(m),
    ),
  };

  let writing: Promise<void> = Promise.resolve();
  const flush = (): Promise<void> => {
    writing = writing.then(async () => {
      const batch = notes;
      notes = [];
      try {
        if (batch.length > 0)
          await deps.db.withPlatform(({ db }) =>
            db
              .insertInto('platform.mail_delivery')
              .values(
                batch.map((n) => ({
                  at: n.at,
                  kind: n.kind,
                  result: n.result,
                  error_code: n.errorCode,
                  business_id: n.businessId,
                  address_hash: n.addressHash,
                })),
              )
              .execute(),
          );
      } catch {
        deps.onWriteFailure?.('mail_delivery_write_failed');
      }
    });
    return writing;
  };
  // started with the process, outside any request or transaction
  const timer = setInterval(() => void flush(), deps.flushEveryMs ?? 10_000);
  timer.unref();
  // the 90-day clean-up: hourly, in its own transaction, never in a batch write
  const pruner = setInterval(
    () =>
      void pruneMailDeliveries(deps.db, deps.clock).catch(() =>
        deps.onWriteFailure?.('mail_delivery_prune_failed'),
      ),
    deps.pruneEveryMs ?? 3_600_000,
  );
  pruner.unref();
  return {
    mailer,
    flush,
    stop: () => {
      clearInterval(timer);
      clearInterval(pruner);
    },
  };
}

/** Deletes the delivery rows older than MAIL_DELIVERY_KEEP_DAYS; answers how many went. */
export async function pruneMailDeliveries(db: Pick<Database, 'withPlatform'>, clock: Clock): Promise<number> {
  const r = await db.withPlatform(({ db: tx }) =>
    tx
      .deleteFrom('platform.mail_delivery')
      .where('at', '<', new Date(clock.now().getTime() - MAIL_DELIVERY_KEEP_DAYS * DAY_MS))
      .executeTakeFirst(),
  );
  return Number(r.numDeletedRows);
}

export interface DeliveryCount {
  sent: number;
  failed: number;
  bounced: number;
}

/** Counts of the last `days` days per kind and per business (the 200 businesses with most mails). Numbers only. */
export async function deliveryCounts(
  tx: PlatformTx,
  input: { now: Date; days: number },
): Promise<{
  days: number;
  byKind: ({ kind: string } & DeliveryCount)[];
  byBusiness: ({ businessId: string } & DeliveryCount)[];
}> {
  const since = new Date(input.now.getTime() - input.days * DAY_MS);
  const kinds = await tx.db
    .selectFrom('platform.mail_delivery')
    .select((eb) => [
      'kind',
      eb.fn.count<string>('id').filterWhere('result', '=', 'sent').as('sent'),
      eb.fn.count<string>('id').filterWhere('result', '=', 'failed').as('failed'),
      eb.fn.count<string>('id').filterWhere('result', '=', 'bounced').as('bounced'),
    ])
    .where('at', '>=', since)
    .groupBy('kind')
    .orderBy('kind')
    .execute();
  const businesses = await tx.db
    .selectFrom('platform.mail_delivery')
    .select((eb) => [
      'business_id',
      eb.fn.count<string>('id').filterWhere('result', '=', 'sent').as('sent'),
      eb.fn.count<string>('id').filterWhere('result', '=', 'failed').as('failed'),
      eb.fn.count<string>('id').filterWhere('result', '=', 'bounced').as('bounced'),
    ])
    .where('at', '>=', since)
    .where('business_id', 'is not', null)
    .groupBy('business_id')
    .orderBy((eb) => eb.fn.countAll(), 'desc')
    .orderBy('business_id')
    .limit(200)
    .execute();
  const n = (r: { sent: string; failed: string; bounced: string }): DeliveryCount => ({
    sent: Number(r.sent),
    failed: Number(r.failed),
    bounced: Number(r.bounced),
  });
  return {
    days: input.days,
    byKind: kinds.map((r) => ({ kind: r.kind, ...n(r) })),
    byBusiness: businesses.map((r) => ({ businessId: r.business_id as string, ...n(r) })),
  };
}

export class MailLookupRefused extends Error {
  constructor() {
    super('a lookup takes one whole e-mail address');
  }
}

/**
 * The last deliveries to ONE address, found by its keyed hash: kind, result, error code, business id and time. Anything
 * but one whole plain address is refused (no partial search). The answer never holds the address.
 */
export async function lookupDeliveries(
  tx: PlatformTx,
  hmacKey: Buffer,
  address: string,
  limit = 20,
): Promise<
  { at: string; kind: string; result: string; errorCode: string | null; businessId: string | null }[]
> {
  const normalised = address.normalize('NFKC').trim().toLowerCase();
  if (!isPlainAddress(normalised)) throw new MailLookupRefused();
  const rows = await tx.db
    .selectFrom('platform.mail_delivery')
    .select(['at', 'kind', 'result', 'error_code', 'business_id'])
    .where('address_hash', '=', mailAddressHash(hmacKey, normalised))
    .orderBy('at', 'desc')
    .orderBy('id', 'desc')
    .limit(Math.min(Math.max(limit, 1), 50))
    .execute();
  return rows.map((r) => ({
    at: r.at.toISOString(),
    kind: r.kind,
    result: r.result,
    errorCode: r.error_code,
    businessId: r.business_id,
  }));
}
