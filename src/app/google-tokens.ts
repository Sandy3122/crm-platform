// Google access tokens, kept only in this process's memory (M16-14b part 2; plan m16-14b2 outline point 2).
//
//   * Key: the connection id, its business (M15) AND its secret reference. A Swap gives a new reference, so the old token is never used for the new row,
//     and a removed connection's key never matches again.
//   * An access token is used while now < expiresAt - 5 minutes; otherwise it is renewed through the sign-in client's `refresh`
//     (google-oauth.ts, the one place that reveals the refresh token).
//   * One renewal at a time per key: every caller of the key shares the pending one; it is dropped when it ends (ok or not).
//   * Not ok (`access_expired`, `busy`, `unusable`) is passed on unchanged and nothing is kept.
//   * Keys not used for an hour go; at most 10,000 are kept (the least recently used goes first). When the account read finds the
//     connection gone or its reference changed, its tokens go at once (`drop`, google-ad-senders.ts).
// A token is never logged, never in a work item, an error or a metric: it lives here and in the request's header only.
import type { GoogleRefreshAnswer, GoogleRefreshSource } from '../platform/adresults/google-oauth.ts';
import type { GoogleAccessAnswer } from '../platform/adresults/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { SecretRef, SecretStore } from '../platform/secrets/index.ts';

const MINUTE = 60_000;
/** renewed this long before the token's end */
export const GOOGLE_RENEW_BEFORE_MS = 5 * MINUTE;
const UNUSED_MS = 60 * MINUTE;
const MAX_KEYS = 10_000;

/** The part of the sign-in client a token source needs (14a part 2 builds the one client; its `refresh` is passed here). */
export type GoogleRefresh = (source: GoogleRefreshSource) => Promise<GoogleRefreshAnswer>;

interface Kept {
  token?: { accessToken: { expose(): string }; expiresAt: number } | undefined;
  pending?: Promise<GoogleAccessAnswer> | undefined;
  usedAt: number;
}

export class GoogleTokens {
  readonly #refresh: GoogleRefresh;
  readonly #secrets: SecretStore;
  readonly #clock: Clock;
  readonly #kept = new Map<string, Kept>();

  constructor(d: { refresh: GoogleRefresh; secrets: SecretStore; clock: Clock }) {
    this.#refresh = d.refresh;
    this.#secrets = d.secrets;
    this.#clock = d.clock;
  }

  /** An access token for this connection: the kept one, or a renewed one. */
  get(connection: {
    readonly id: string;
    readonly secretRef: SecretRef;
    /** the business of the connection: part of the key, and its token must carry that business's tag (M15) */
    readonly tenantId: string;
  }): Promise<GoogleAccessAnswer> {
    const now = this.#clock.now().getTime();
    this.#tidy(now);
    const key = `${connection.id}\u0000${connection.tenantId}\u0000${connection.secretRef}`;
    const kept = this.#kept.get(key) ?? { usedAt: now };
    kept.usedAt = now;
    this.#kept.delete(key); // set again last: the map's order is the order of use
    this.#kept.set(key, kept);
    if (kept.token && now < kept.token.expiresAt - GOOGLE_RENEW_BEFORE_MS)
      return Promise.resolve({ kind: 'ok', accessToken: kept.token.accessToken });
    if (kept.pending) return kept.pending;
    const pending = this.#refresh({
      secrets: this.#secrets,
      secretRef: connection.secretRef,
      tenantId: connection.tenantId,
    }).then(
      (a): GoogleAccessAnswer => {
        if (a.kind === 'ok') {
          kept.token = { accessToken: a.accessToken, expiresAt: a.expiresAt.getTime() };
          return { kind: 'ok', accessToken: a.accessToken };
        }
        kept.token = undefined;
        return a;
      },
      (): GoogleAccessAnswer => {
        kept.token = undefined;
        return { kind: 'unusable' };
      },
    );
    kept.pending = pending.finally(() => {
      kept.pending = undefined;
    });
    return kept.pending;
  }

  /** Drops the tokens of this connection, all of them or those of another reference than `keep` (the row is gone or swapped). */
  drop(connectionId: string, keep?: SecretRef): void {
    const prefix = `${connectionId}\u0000`;
    for (const k of [...this.#kept.keys()])
      if (k.startsWith(prefix) && (keep === undefined || !k.endsWith(`\u0000${keep}`))) this.#kept.delete(k);
  }

  /** How many keys are kept. */
  size(): number {
    return this.#kept.size;
  }

  #tidy(now: number): void {
    for (const [k, v] of this.#kept) {
      if (this.#kept.size <= MAX_KEYS && v.usedAt > now - UNUSED_MS) break; // the rest were used later
      if (!v.pending) this.#kept.delete(k);
    }
  }
}
