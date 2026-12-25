// M16 C0: rows and helpers for the tests of the storage of a business's connections to Meta and Google (`adresult.connection`,
// `adresult.google_sign_in`). Written from the plan (.local/m16-plans/m16-12b-14-plan.md, section 4, its "decided" part and the
// changes after the plan check, points 2 to 5) and the migration of the branch, not from the module's code. Synthetic data only: made-up
// account numbers, secrets that are random letters, example.invalid addresses.
//
// Rows are written as the database owner (a raw `postgres` client), so each case is exact; the tests of the rules of the tables go
// through the application role where the rights are the point.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { uuidv7 } from '../../src/platform/ids.ts';
import { newSecretRef, type SecretRef } from '../../src/platform/secrets/index.ts';

export { CHECK, DENIED, FOREIGN_KEY, pgCode, UNIQUE } from './ad-result.ts';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** the two tables of the storage, and the table the new column is in */
export const CONNECTION_TABLES = ['adresult.connection', 'adresult.google_sign_in'] as const;
export type Status = 'pending' | 'active' | 'needs_token' | 'removed';
export type Platform = 'meta' | 'google';
export type Purpose = 'results' | 'test' | 'whatsapp';

/** the secret purposes of the plan (section 4) */
export const META_PURPOSE = 'meta_events_token';
export const GOOGLE_PURPOSE = 'google_ads_refresh';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
/** a value that is only letters: it can never look like a phone number, an e-mail address or a hex token to a log filter */
export const letters = (n = 24): string => Array.from(randomBytes(n), (b) => LETTERS.charAt(b % 26)).join('');
/** a made-up Meta dataset number */
export const datasetId = (): string => `9${Array.from(randomBytes(11), (b) => b % 10).join('')}`;
/** a made-up Google customer number: exactly ten digits */
export const customerId = (): string => `7${Array.from(randomBytes(9), (b) => b % 10).join('')}`;

export interface ConnectionRow {
  id?: string;
  platform?: Platform;
  purpose?: Purpose;
  accountId?: string;
  loginAccountId?: string | null;
  waAccountId?: string | null;
  /** `undefined`: a fresh reference for a status that needs one; `null`: none */
  secretRef?: string | null;
  status?: Status;
  health?: 'ok' | 'access_expired' | 'blocked';
  healthCode?: string | null;
  connectedBy?: string | null;
  createdAt?: Date;
}

/** a connection row, as the owner writes it; answers its id and the reference it names (null: none) */
export async function insertConnection(
  pg: Client,
  tenantId: string,
  o: ConnectionRow = {},
): Promise<{ id: string; secretRef: string | null }> {
  const id = o.id ?? uuidv7();
  const platform = o.platform ?? 'meta';
  const purpose = o.purpose ?? 'results';
  const status = o.status ?? 'active';
  const needsRef = status === 'pending' || status === 'active';
  const secretRef =
    o.secretRef === undefined
      ? needsRef || status === 'removed'
        ? (newSecretRef(platform === 'meta' ? META_PURPOSE : GOOGLE_PURPOSE) as string)
        : null
      : o.secretRef;
  const at = o.createdAt ?? new Date();
  await pg.query(
    `insert into adresult.connection (tenant_id, id, platform, purpose, account_id, login_account_id, wa_account_id, secret_ref,
                                      status, health, health_code, connected_by, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
    [
      tenantId,
      id,
      platform,
      purpose,
      o.accountId ?? (platform === 'meta' ? datasetId() : customerId()),
      o.loginAccountId ?? null,
      o.waAccountId === undefined ? (purpose === 'whatsapp' ? datasetId() : null) : o.waAccountId,
      secretRef,
      status,
      o.health ?? 'ok',
      o.healthCode ?? null,
      o.connectedBy ?? null,
      at,
    ],
  );
  return { id, secretRef };
}

export interface SignInRow {
  id?: string;
  stateHash?: Buffer;
  memberId?: string;
  sessionRef?: Buffer;
  accountId?: string | null;
  loginAccountId?: string | null;
  createdAt?: Date;
  /** default: 10 minutes after the start (the most the table allows) */
  expiresAt?: Date;
  usedAt?: Date | null;
}
/** a Google sign-in in progress, as the owner writes it */
export async function insertSignIn(pg: Client, tenantId: string, o: SignInRow = {}): Promise<string> {
  const id = o.id ?? uuidv7();
  const at = o.createdAt ?? new Date();
  await pg.query(
    `insert into adresult.google_sign_in (tenant_id, id, state_hash, member_id, session_ref, account_id, login_account_id, expires_at, used_at, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      tenantId,
      id,
      o.stateHash ?? randomBytes(32),
      o.memberId ?? uuidv7(),
      o.sessionRef ?? randomBytes(32),
      o.accountId === undefined ? customerId() : o.accountId,
      o.loginAccountId ?? null,
      o.expiresAt ?? new Date(at.getTime() + 10 * MINUTE),
      o.usedAt ?? null,
      at,
    ],
  );
  return id;
}

export const connectionsOf = async (pg: Client, tenantId: string) =>
  (
    await pg.query(
      `select id, platform, purpose, account_id, secret_ref, status, health, health_code
         from adresult.connection where tenant_id = $1 order by created_at, id`,
      [tenantId],
    )
  ).rows as {
    id: string;
    platform: Platform;
    purpose: Purpose;
    account_id: string;
    secret_ref: string | null;
    status: Status;
    health: string;
    health_code: string | null;
  }[];

export type { SecretRef };
