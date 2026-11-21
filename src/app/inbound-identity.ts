// The inbound identity port (M4-05; PADR-014, 028, 035, 048): the composition root's implementation of
// `InboundIdentityPort`, joining the inbox processor (platform) to the contact and conversation modules. It runs inside
// the processor's transaction and uses only the modules' public commands, so every write has its feed entry and audit
// row (origin `integration`, ids only).
//
// Identity, never guessed:
//  * exactly one active Contact on the number: the thread attaches to it (the Contact is not renamed);
//  * none: a Contact is created (the profile name, else "WhatsApp contact") with the phone, and the thread attaches;
//  * two or more (a family phone), a sender with no phone number, or a number that is not a valid phone: the thread is
//    held for staff with no Contact. No candidate id is written anywhere (work item, event, feed, audit, log).
// Location of a new Contact or thread: the connection has no Location mapping yet, so the tenant's first Location
// (oldest, then id), and an attached Contact's own Location when it has one.
//
// Keywords: the opt-out or opt-in is a record on the CONTACT POINT (no Contact), source `reply_stop` or `reply_start`.
// A number-level record stops every Contact on a shared number, survives an erasure of one Contact (erasure removes
// only a Contact's own records) and a later number-level opt-in is the only thing that clears it. Append-only.
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  findContactsByPoint,
  getContact,
  listContactPoints,
  recordConsent,
} from '../modules/contact/index.ts';
import { createConversation, getConversation } from '../modules/conversation/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import type {
  InboundCall,
  InboundIdentityPort,
  KeywordRequest,
  ThreadAnswer,
  ThreadRequest,
} from '../platform/inbound/port.ts';
import { normalizePhone } from '../platform/locale/index.ts';

export const NEW_CONTACT_NAME = 'WhatsApp contact';

/** A fixed code, never a value: the item retries and then goes to the dead letters with this code. */
class InboundIdentityError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const ctxOf = (clock: Clock, call: InboundCall): ContactCtx => ({
  tx: call.tx,
  clock,
  registry: call.registry,
  actor: { actorType: 'system', actorId: null, correlationId: call.correlationId },
  origin: 'integration',
});

/** The number as stored on a contact point (E.164), or undefined when it is not a valid phone. */
const e164Of = (digits: string): string | undefined => normalizePhone(`+${digits}`, '')?.e164;

async function firstLocation(tx: TenantTx): Promise<string> {
  const r = await tx.db
    .selectFrom('platform.location')
    .select('id')
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  if (!r) throw new InboundIdentityError('no_location');
  return r.id;
}

const answer = (c: { id: string; version: number }): ThreadAnswer => ({
  conversationId: c.id,
  conversationVersion: c.version,
});

async function heldThread(c: ContactCtx): Promise<ThreadAnswer> {
  return answer(
    await createConversation(c, {
      channel: 'whatsapp',
      contactId: null,
      locationId: await firstLocation(c.tx),
      flaggedForStaff: true,
    }),
  );
}

async function attachedThread(c: ContactCtx, contactId: string): Promise<ThreadAnswer> {
  const contact = await getContact(c.tx, contactId);
  return answer(
    await createConversation(c, {
      channel: 'whatsapp',
      contactId,
      locationId: contact?.locationId ?? (await firstLocation(c.tx)),
    }),
  );
}

async function newContact(c: ContactCtx, e164: string, profileName: string | undefined): Promise<string> {
  const created = await createContact(c, {
    name: profileName ?? NEW_CONTACT_NAME,
    locationId: await firstLocation(c.tx),
  });
  await addContactPoint(c, created.id, { kind: 'phone', value: e164, primary: true });
  return created.id;
}

async function resolveThread(clock: Clock, req: ThreadRequest): Promise<ThreadAnswer> {
  const c = ctxOf(clock, req);
  if (req.conversationId !== null) {
    const existing = await getConversation(req.tx, req.conversationId);
    // the platform row names a thread that is not there: an error, never "make another" (PADR-019)
    if (!existing) throw new InboundIdentityError('conversation_missing');
    return answer(existing);
  }
  if (req.sender.kind !== 'phone') return heldThread(c);
  const e164 = e164Of(req.sender.digits);
  if (e164 === undefined) return heldThread(c);
  const ids = await findContactsByPoint(req.tx, { kind: 'phone', value: e164 });
  if (ids.length > 1) return heldThread(c);
  const contactId = ids[0] ?? (await newContact(c, e164, req.profileName));
  return attachedThread(c, contactId);
}

/** The contact point of the number, found through a Contact that uses it; undefined when nobody uses it. */
async function pointOf(tx: TenantTx, e164: string): Promise<string | undefined> {
  const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: e164 });
  if (contactId === undefined) return undefined;
  const points = await listContactPoints(tx, contactId);
  return points.find((p) => p.kind === 'phone' && p.value === e164)?.id;
}

async function recordKeyword(clock: Clock, req: KeywordRequest): Promise<void> {
  const e164 = e164Of(req.sender.digits);
  const pointId = e164 === undefined ? undefined : await pointOf(req.tx, e164);
  // no contact point (an invalid number held for staff): the platform's own opt-out flag is the record
  if (pointId === undefined) return;
  await recordConsent(ctxOf(clock, req), {
    contactPointId: pointId,
    channel: 'whatsapp',
    purpose: 'marketing',
    kind: req.keyword,
    source: req.keyword === 'opt_out' ? 'reply_stop' : 'reply_start',
  });
}

export function createInboundIdentity(deps: { clock: Clock }): InboundIdentityPort {
  return {
    resolveThread: (req) => resolveThread(deps.clock, req),
    recordKeyword: (req) => recordKeyword(deps.clock, req),
  };
}
