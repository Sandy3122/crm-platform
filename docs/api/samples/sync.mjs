// Keeps a copy of the clinic's records: one full read, then the change feed. Use it with ApiClient from client.mjs.
//
// `store` is your database. It needs these functions (all may be async):
//   getCursor(), setCursor(cursor)
//   put(type, record)            insert or replace by record.id
//   remove(type, id)             does nothing when the record is not there
//   has(type, id)                true when you hold the record
//   ids(type)                    the ids you hold of this type
//   idsOfContact(type, contactId)  the ids you hold of this type that belong to this Contact
import { ApiError } from './client.mjs';

/** `resource_type` in the feed, and the list route that serves it. Leave out what your client may not read. */
export const RESOURCES = {
  contact: '/v1/contacts',
  company: '/v1/companies',
  inquiry: '/v1/inquiries',
  deal: '/v1/deals',
  task: '/v1/tasks',
  conversation: '/v1/conversations',
};
/** These belong to a Contact (`contact_id`, or `primary_contact_id` for a Deal). */
const OF_A_CONTACT = ['inquiry', 'deal', 'task', 'conversation'];

/**
 * Only the lists give a conversation the Contact's name, and a rename gives the conversation no entry: a saved name would stay as it
 * was. Only the read of one conversation gives the headline. Your copy must not depend on how a record came, so neither is saved.
 */
const NOT_SAVED = { conversation: ['contact_display_name', 'referral_headline'] };

export class Sync {
  constructor(api, store, resources = RESOURCES) {
    this.api = api;
    this.store = store;
    this.resources = resources;
  }

  /** Call this every few minutes, and when a webhook arrives. Never two runs at the same time. */
  async run() {
    const cursor = await this.store.getCursor();
    if (!cursor) return this.fullRead();
    try {
      await this.#follow(cursor, (entry) => this.#apply(entry));
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 410 && error.code === 'cursor_expired'))
        throw error;
      await this.fullRead();
    }
  }

  /** The first load, and the way back after 410. The order matters: first the end of the feed, then the lists. */
  async fullRead() {
    const cursor = await this.#follow(null, () => {});
    for (const [type, path] of Object.entries(this.resources)) {
      const gone = new Set(await this.store.ids(type));
      const all = type === 'company' ? `${path}?include_archived=true` : path;
      for await (const record of this.api.list(all)) {
        await this.#save(type, record);
        gone.delete(record.id);
      }
      for (const id of gone) await this.store.remove(type, id);
    }
    // saved last: if the full read stops half way, the next run starts it again
    await this.store.setCursor(cursor);
  }

  /** Pages to the end of the feed. With a cursor to start from, the place is saved after every page. */
  async #follow(start, handle) {
    let next = start;
    for (;;) {
      const query = new URLSearchParams({ limit: '200', ...(next ? { cursor: next } : {}) });
      const { body } = await this.api.request('GET', `/v1/changes?${query}`);
      // reading a record once is enough, however often it changed: keep the last entry of each one
      const last = new Map();
      for (const entry of body.data) last.set(`${entry.resource_type}/${entry.id}`, entry);
      for (const entry of last.values()) await handle(entry);
      if (start) await this.store.setCursor(body.resume_cursor);
      // a page can be empty although more follow: only next_cursor says that this is the end
      if (body.next_cursor === null) return body.resume_cursor;
      next = body.next_cursor;
    }
  }

  async #apply(entry) {
    const { resource_type: type, id, change_type: change, merged_into: survivor } = entry;
    if (!this.resources[type]) return; // a type you do not keep, or one that is newer than your program
    const known = await this.store.has(type, id);
    await this.refresh(type, id);
    if (type !== 'contact') return;
    if (survivor) await this.refresh('contact', survivor);
    if (change === 'created' || change === 'updated') {
      // a Contact that came back after a hold brings its records with it, and they have no entries of their own
      if (change === 'updated' && !known) await this.#readRecordsOfContact(id);
      return;
    }
    // merged, erased or out of reach: what you hold of this Contact has moved, changed or is no longer yours to read
    for (const child of OF_A_CONTACT) {
      if (!this.resources[child]) continue;
      for (const childId of await this.store.idsOfContact(child, id)) await this.refresh(child, childId);
    }
  }

  /** The feed says only THAT a record changed. This reads how it is now, so an old or repeated entry does no harm. */
  async refresh(type, id) {
    try {
      const { body } = await this.api.request('GET', `${this.resources[type]}/${id}`);
      await this.#save(type, body);
    } catch (error) {
      // 301 merged into another record, 404 not there or not yours, 410 erased: your copy has to go
      if (!(error instanceof ApiError && [301, 404, 410].includes(error.status))) throw error;
      await this.store.remove(type, id);
    }
  }

  async #save(type, record) {
    const kept = Object.entries(record).filter(([field]) => !NOT_SAVED[type]?.includes(field));
    await this.store.put(type, Object.fromEntries(kept));
  }

  async #readRecordsOfContact(id) {
    for (const child of OF_A_CONTACT) {
      if (!this.resources[child]) continue;
      try {
        for await (const record of this.api.list(`/v1/contacts/${id}${this.resources[child].slice(3)}`))
          await this.#save(child, record);
      } catch (error) {
        if (!(error instanceof ApiError && [301, 404, 410].includes(error.status))) throw error;
      }
    }
  }
}
