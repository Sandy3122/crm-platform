// Shared by the inbox specs (M4-09): the API of the shared inbox as one mock with recorders, the browser the way the
// calendar specs open it (clock pinned, zone Asia/Dubai), and the contract of a write of the inbox. Synthetic data only.
import { type Browser, expect, type Page, type Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { byMethod, etagged, mockSignedIn, recordWrites, SESSION } from '../fixtures';
import { mockCalendar, resource, seen, service } from './scheduling';
import {
  type Answer,
  conversation,
  contact,
  id,
  INBOX_NOW,
  inboxId,
  json,
  message,
  page1,
  refuse,
  template,
} from './synthetic';

type S = components['schemas'];

export const NOW = new Date(INBOX_NOW);
const C1_ID = inboxId('conversation', 1);
/** The signed-in member (the API names no "me": see the report, a contract gap for "Assign to me"). */
export const ME = inboxId('membership', 1);
export const COLLEAGUE = inboxId('membership', 2);
/** The folder counts the scene answers (GET /v1/conversations/counts): one number per folder, and the cap. */
export const COUNTS: S['ConversationCounts'] = { unassigned: 197, mine: 3, mentions: 0, pinned: 2, open: 240, resolved: 12, cap: 999 };
/** The business's chat tags: one live, one retired (a retired tag is never offered as a filter). */
export const TAG_FOLLOW_UP = '01900000-0000-7000-8000-e40000000001';
export const TAG_OLD = '01900000-0000-7000-8000-e40000000002';
export const UUID_V = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A browser the way the calendar specs open one: Dubai, a fixed clock, no animation, optionally dark, Arabic or narrow. */
export async function openInbox(
  browser: Browser,
  opts: { scheme?: 'light' | 'dark'; rtl?: boolean; viewport?: { width: number; height: number } } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  return page;
}

/** The default thread messages, NEWEST FIRST as `order=newest` returns them: 3 (from the person), 2 (ours), 1 (person). */
export const newestFirst = (conversationN = 1): S['ConversationMessage'][] => [
  message(3, { direction: 'inbound' }, conversationN),
  message(2, { direction: 'outbound' }, conversationN),
  message(1, { direction: 'inbound' }, conversationN),
];

export interface SceneOpts {
  /** the list rows (default: threads 1 and 2) */
  rows?: S['Conversation'][];
  /** extra fields of the thread read (for example `referral_headline`), by conversation id */
  detail?: Record<string, Partial<S['Conversation']>>;
  /** messages answer (default: one page, newest first, of the default messages) */
  messages?: Answer;
  templates?: S['ConversationTemplateList']['data'];
  /** replies to the 1st, 2nd... write of each route */
  reply?: Answer[];
  assign?: Answer[];
  unassign?: Answer[];
  resolve?: Answer[];
  reopen?: Answer[];
  resolveHold?: Answer[];
  create?: Answer[];
  /** replaces the whole list answer */
  list?: Answer;
  /** the chat's notes (M15-IX group B; default none) and replies to the 1st, 2nd... note written */
  notes?: S['ConversationNote'][];
  addNote?: Answer[];
  /** the quick replies (default none) */
  quickReplies?: S['QuickReply'][];
  /** replies to the 1st, 2nd... upload */
  upload?: Answer[];
}

const written = (n: number): Answer => json({ id: inboxId('conversation', 1), version: n });

/** What the server does with the list filters (Held and Needs reply are flags), so a folder can show a true empty state. */
function serverList(rows: S['Conversation'][]): Answer & { urls: URL[] } {
  return seen((route: Route) => {
    const q = new URL(route.request().url()).searchParams;
    const on = (k: string) => q.get(k) === 'true';
    const out = rows
      .filter((r) => !on('mine') || r.assignee_membership_id === ME)
      .filter((r) => !on('unassigned') || r.assignee_membership_id == null)
      .filter((r) => !on('held') || r.identity_state === 'held_for_staff')
      .filter((r) => !on('needs_reply') || r.needs_reply === true)
      .filter((r) => {
        switch (q.get('folder')) {
          case 'mine':
            return r.status !== 'closed' && r.assignee_membership_id === ME;
          case 'unassigned':
            return r.status !== 'closed' && r.assignee_membership_id == null;
          case 'mentions':
            return false;
          case 'pinned':
            return r.pinned === true;
          case 'open':
            return r.status !== 'closed';
          case 'resolved':
            return r.status === 'closed';
          default:
            return true;
        }
      })
      .filter((r) => !q.get('tag_id') || (r.tag_ids ?? []).includes(q.get('tag_id') ?? ''));
    return page1(out)(route);
  });
}

/** Every call the inbox and the booking sheet make, answered; every write is recorded in order. */
export function inboxScene(opts: SceneOpts = {}) {
  const rows = opts.rows ?? [conversation(1), conversation(2)];
  const list = serverList(rows);
  const versions = new Map<string, number>();
  const detailReads: string[] = [];
  const detail = (route: Route) => {
    const cid = new URL(route.request().url()).pathname.split('/').at(-1) ?? '';
    detailReads.push(cid);
    const row = rows.find((r) => r.id === cid);
    if (!row) return route.fulfill({ status: 404, json: { code: 'not_found', status: 404, title: 'Not found' } });
    const { contact_display_name: _name, ...rest } = row; // the thread read does not carry the name (follow contact_id)
    const body = { ...rest, version: versions.get(cid) ?? row.version, ...(opts.detail?.[cid] ?? {}) };
    return etagged(body, `"${body.version}"`)(route);
  };
  const messages = seen(opts.messages ?? json({ data: newestFirst(), next_cursor: null }));
  const templates = seen(json({ data: opts.templates ?? [template('test_visit_reminder'), template('test_offer', { category: 'marketing' })] }));
  const reply = recordWrites(json({ id: inboxId('message', 999) }, 202), opts.reply);
  const assign = recordWrites(written(2), opts.assign);
  const unassign = recordWrites(written(2), opts.unassign);
  const resolve = recordWrites(written(2), opts.resolve);
  const reopen = recordWrites(written(2), opts.reopen);
  const resolveHold = recordWrites(written(2), opts.resolveHold);
  const search = recordWrites(
    json({
      data: [
        { id: id('contact', 1), name: 'Test Contact One', location_id: id('location', 1), date_of_birth: '1990-03-10', phone_last4: '0001' },
        { id: id('contact', 2), name: 'Test Contact Two', location_id: id('location', 1), date_of_birth: null, phone_last4: '0002' },
      ],
      next_cursor: null,
    }),
  );
  const bookings = recordWrites(byMethod({ GET: page1([]), POST: json(BOOKED, 201) }), opts.create);
  const assignable = seen(
    json({
      people: [
        { id: ME, display_name: 'test.me@example.invalid' },
        { id: COLLEAGUE, display_name: 'test.colleague@example.invalid' },
      ],
      teams: [],
    }),
  );
  const counts = seen(json(COUNTS));
  // group B: the chat's notes and their writes, the mention mark, quick replies and uploads (nothing by default)
  const notes = recordWrites(byMethod({ GET: json({ data: opts.notes ?? [], next_cursor: null }), POST: json({ id: inboxId('message', 701) }, 201) }), opts.addNote);
  const noteOne = recordWrites(byMethod({ PUT: json({ id: inboxId('message', 701) }), DELETE: (route) => route.fulfill({ status: 204 }) }));
  const mentionsRead = recordWrites((route) => route.fulfill({ status: 204 }));
  const upload = recordWrites(
    json({ id: inboxId('message', 801), conversation_id: C1_ID, kind: 'image', mime: 'image/png', bytes: 70, created_at: INBOX_NOW }, 201),
    opts.upload,
  );
  const handlers: Record<string, Answer> = {
    '/v1/conversations': opts.list ?? list,
    '/v1/conversations/:id': detail,
    '/v1/conversations/:id/messages': messages,
    '/v1/conversations/:id/templates': templates,
    '/v1/conversations/:id/reply': reply,
    '/v1/conversations/:id/assign': assign,
    '/v1/conversations/:id/unassign': unassign,
    '/v1/conversations/:id/resolve': resolve,
    '/v1/conversations/:id/reopen': reopen,
    '/v1/conversations/:id/resolve-hold': resolveHold,
    // the person at the desk holds conversations.manage but NOT members.manage: the member list is refused, and "Assign to…"
    // reads who the thread can be given to from its own assignable route (the owner's point: a salesperson can assign)
    '/v1/members': refuse(403, 'forbidden', 'Forbidden'),
    '/v1/conversations/:id/assignable': assignable,
    // the session names the signed-in person's membership (who wrote a note, who is left out of the mention list)
    '/v1/auth/session': (route) =>
      route.request().method() === 'GET' ? json({ ...SESSION, membership_id: ME })(route) : route.fallback(),
    '/v1/conversations/counts': counts,
    '/v1/conversations/:id/notes': notes,
    '/v1/conversations/:id/notes/:id': noteOne,
    '/v1/conversations/:id/mentions/read': mentionsRead,
    '/v1/conversations/:id/attachments': upload,
    '/v1/quick-replies': json({ data: opts.quickReplies ?? [] }),
    '/v1/conversation-tags': json({
      data: [
        { id: TAG_FOLLOW_UP, label: 'Follow up', retired: false },
        { id: TAG_OLD, label: 'Old campaign', retired: true },
      ],
    }),
    '/v1/contacts/:id': (route) => {
      const n = Number(new URL(route.request().url()).pathname.slice(-10));
      return json(contact(n))(route);
    },
    '/v1/search': search,
    '/v1/scheduling/services': json({ data: [service(1, { name: 'Test cleaning' })], next_cursor: null }),
    '/v1/scheduling/resources': json({ data: [resource(1, { name: 'Test Dr One' })], next_cursor: null }),
    '/v1/scheduling/availability': json({ data: SLOTS, truncated: false }),
    '/v1/bookings': bookings,
  };
  return {
    rows,
    list,
    messages,
    templates,
    reply,
    assign,
    unassign,
    resolve,
    reopen,
    resolveHold,
    search,
    bookings,
    assignable,
    counts,
    notes,
    noteOne,
    mentionsRead,
    upload,
    detailReads,
    setVersion: (cid: string, v: number) => versions.set(cid, v),
    handlers,
    install: (page: Page, over: Record<string, Answer> = {}) =>
      mockCalendar(page, { services: [service(1, { name: 'Test cleaning' })], resources: [resource(1, { name: 'Test Dr One' })] }, { ...handlers, ...over }),
  };
}

/** 14:00 and 14:30 in Dubai on the pinned Monday, for the one resource */
const SLOTS = [
  { resource_id: resource(1).id, starts_at: '2030-03-11T10:00:00.000Z', ends_at: '2030-03-11T10:30:00.000Z' },
  { resource_id: resource(1).id, starts_at: '2030-03-11T10:30:00.000Z', ends_at: '2030-03-11T11:00:00.000Z' },
];
export const BOOKED = {
  id: '01900000-0000-7000-8000-a30000000050',
  location_id: id('location', 1),
  service_id: service(1).id,
  starts_at: '2030-03-11T10:00:00.000Z',
  ends_at: '2030-03-11T10:30:00.000Z',
  status: 'booked',
  capacity: 1,
  version: 1,
  resource_ids: [resource(1).id],
  attendee_count: 1,
  created_at: INBOX_NOW,
  updated_at: INBOX_NOW,
  sync_state: null,
};

/** A problem answer with one field error (`bad_request` with errors[0].code), like the send path and resolve-hold refuse. */
export const badRequest =
  (code: string, field = 'text'): Answer =>
  (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/problem+json',
      headers: { 'x-correlation-id': 'corr-0001' },
      body: JSON.stringify({ type: 'about:blank', title: 'Bad request', status: 400, code: 'bad_request', errors: [{ field, code }] }),
    });

/**
 * The contract of one write of the inbox. Every one is a POST with the CSRF token and an Idempotency-Key (UUID).
 * assign, unassign, resolve and reopen carry If-Match (the thread's ETag); reply and resolve-hold carry none.
 * `body: undefined` means no JSON body or `{}` is accepted (an action).
 */
export function expectInboxWrite(
  sent: { method: string; path: string; headers: Record<string, string>; body: unknown } | undefined,
  want: { path: string; ifMatch: string | null; body?: unknown },
): string {
  expect(sent, `a POST ${want.path} was sent`).toBeDefined();
  if (!sent) return '';
  expect(`${sent.method} ${sent.path}`).toBe(`POST ${want.path}`);
  const key = sent.headers['idempotency-key'] ?? '';
  expect(key, 'Idempotency-Key is a UUID').toMatch(UUID_V);
  expect(sent.headers['x-csrf-token']).toBe(SESSION.csrf_token);
  if (want.ifMatch === null) expect(sent.headers['if-match'], 'no If-Match on this write').toBeUndefined();
  else expect(sent.headers['if-match']).toBe(want.ifMatch);
  if ('body' in want && want.body !== undefined) expect(sent.body).toEqual(want.body);
  else expect(sent.body === undefined || JSON.stringify(sent.body) === '{}', 'no body fields').toBe(true);
  return key;
}

/** Everything IndexedDB holds as one string (database names and every record), for the privacy specs. */
export async function indexedDbText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const out: unknown[] = [];
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const info of dbs) {
      if (!info.name) continue;
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name as string);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const stores: Record<string, unknown> = {};
      for (const name of Array.from(db.objectStoreNames)) {
        stores[name] = await new Promise((res) => {
          const r = db.transaction(name).objectStore(name).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => res(null);
        });
      }
      db.close();
      out.push({ name: info.name, stores });
    }
    return JSON.stringify(out);
  });
}

/** The thread pane and the list pane (data-pane hooks, see the header of inbox.spec.ts). */
export const listPane = (page: Page) => page.locator('[data-pane="list"]');
/** The folder column (a listbox, drawn while no thread squeezes it) and one of its folders or chat tags, by its name. */
export const folderColumn = (page: Page) => page.getByRole('listbox', { name: 'Folders' });
export const folderOption = (page: Page, name: string) =>
  folderColumn(page).getByRole('option', { name: new RegExp(`^${name}`) });
/** Open a folder or chat tag from whichever look is drawn: the column, or the compact menu at the top of the list pane. */
export async function chooseFolder(page: Page, name: string): Promise<void> {
  if (await folderColumn(page).isVisible()) {
    await folderOption(page, name).click();
    return;
  }
  await listPane(page).locator('[data-action="folder-menu"]').click();
  await page.getByRole('menu', { name: 'Folders' }).getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).click();
}
export const threadPane = (page: Page) => page.locator('[data-pane="thread"]');
