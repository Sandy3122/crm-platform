// The code samples of docs/api/samples, typed for the tests (M12-18). The tests run the files a partner reads, not copies.
import type { Server } from 'node:http';

// biome-ignore lint/suspicious/noExplicitAny: a partner's program knows records as plain JSON
export type Json = any;

export interface ApiClient {
  request(
    method: string,
    path: string,
    o?: { body?: unknown; ifMatch?: string; idempotencyKey?: string },
  ): Promise<{ status: number; body: Json; etag: string | null }>;
  list(path: string): AsyncGenerator<Json>;
}
export interface PartnerStore {
  getCursor(): string | null;
  setCursor(cursor: string): void;
  has(type: string, id: string): boolean;
  put(type: string, record: Json): void;
  remove(type: string, id: string): void;
  ids(type: string): string[];
  idsOfContact(type: string, contactId: string): string[];
}
export interface VerifyInput {
  headers: Record<string, string | undefined>;
  rawBody: string | Uint8Array;
  endpointId: string;
  keys: string[];
  now?: number;
}

const load = async (file: string): Promise<Json> =>
  import(new URL(`../../docs/api/samples/${file}`, import.meta.url).href);

export const makeKeyPair: () => { publicJwk: import('node:crypto').JsonWebKey; privateKeyPem: string } = (
  await load('make-key.mjs')
).makeKeyPair;
const client = await load('client.mjs');
export const PartnerClient: new (o: {
  apiUrl: string;
  tokenUrl: string;
  clientId: string;
  privateKeyPem: string;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}) => ApiClient = client.ApiClient;
const sync = await load('sync.mjs');
export const RESOURCES: Record<string, string> = sync.RESOURCES;
export const PartnerSync: new (
  api: ApiClient,
  store: PartnerStore,
  resources?: Record<string, string>,
) => { run(): Promise<void>; fullRead(): Promise<void> } = sync.Sync;
export const verifyWebhook: (input: VerifyInput) => boolean = (await load('verify-webhook.mjs'))
  .verifyWebhook;
export const createReceiver: (o: {
  endpointId: string;
  keys: () => string[];
  seen: (id: string) => boolean;
  remember: (id: string) => void;
  onChange: (entry: Json) => void | Promise<void>;
  now?: () => number;
}) => Server = (await load('receiver.mjs')).createReceiver;

/** The partner's database, in memory. `records` maps `type/id` to the record as the API gave it. */
export class MemoryStore implements PartnerStore {
  cursor: string | null = null;
  readonly records = new Map<string, Json>();
  getCursor = () => this.cursor;
  setCursor = (cursor: string) => {
    this.cursor = cursor;
  };
  has = (type: string, id: string) => this.records.has(`${type}/${id}`);
  put = (type: string, record: Json) => void this.records.set(`${type}/${record.id}`, record);
  remove = (type: string, id: string) => void this.records.delete(`${type}/${id}`);
  ids = (type: string) => this.#of(type).map((r) => r.id);
  idsOfContact = (type: string, contactId: string) =>
    this.#of(type)
      .filter((r) => (r.contact_id ?? r.primary_contact_id) === contactId)
      .map((r) => r.id);
  #of = (type: string): Json[] =>
    [...this.records].filter(([key]) => key.startsWith(`${type}/`)).map(([, record]) => record);
}

/** Everything the API shows this client now, in the form the store keeps it. `resources`: what the client may read. */
export async function truth(api: ApiClient, resources = RESOURCES): Promise<Map<string, Json>> {
  const all = new Map<string, Json>();
  for (const [type, path] of Object.entries(resources))
    for await (const r of api.list(type === 'company' ? `${path}?include_archived=true` : path))
      all.set(`${type}/${r.id}`, r);
  return all;
}
/** The record without what the rule below leaves out: only there, so a field with the same name anywhere else is compared. */
function compared(type: string, record: Json): Json {
  if (type === 'contact')
    return {
      ...record,
      contact_points: record.contact_points?.map(({ shared: _, ...point }: Json) => point),
    };
  if (type === 'conversation') {
    const { contact_display_name: _name, referral_headline: _headline, ...rest } = record;
    return rest;
  }
  return record;
}
/**
 * The one rule for "the copy is equal". `shared` of a Contact's phone or e-mail says that another Contact has it too: it changes with the OTHER Contact,
 * without an entry (syncing.md), so it is left out. So are the two fields of a conversation that only a list or only a single read gives:
 * sync.mjs does not save them.
 */
export const sorted = (m: Map<string, Json>): [key: string, record: Json][] =>
  JSON.parse(
    JSON.stringify(
      [...m]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, record]) => [key, compared(key.split('/')[0] as string, record)]),
    ),
  );
