// The bearer-token seam (PADR-044, PADR-071 direction): the pipeline asks an IdentityProvider-shaped verifier
// who a token belongs to and never learns which issuer stands behind it. A token is identity only: one
// tenant, one client, no permissions. Whether the client is still active is checked in the tenant
// transaction by the pipeline, so a disabled client stops at its next request.
import { type CryptoKey, createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify, type KeyObject } from 'jose';
import { isUuid } from '../ids.ts';

export interface BearerIdentity {
  issuer: string;
  clientId: string;
  tenantId: string;
}

export interface BearerVerifier {
  /** resolves the identity or rejects; the reason is never shown to the caller */
  verifyBearer(token: string): Promise<BearerIdentity>;
}

export interface JoseVerifierOptions {
  issuer: string;
  /** required: a token minted for another service by the same issuer must not verify here */
  audience: string;
  /** a key, or a key-set resolver such as the issuer's JWKS */
  key: CryptoKey | KeyObject | Uint8Array | JWTVerifyGetKey;
  now?: () => Date;
}

export function createJoseVerifier(opts: JoseVerifierOptions): BearerVerifier {
  return {
    async verifyBearer(token) {
      const verifyOpts = {
        issuer: opts.issuer,
        audience: opts.audience,
        algorithms: ['ES256', 'RS256', 'EdDSA'],
        ...(opts.now ? { currentDate: opts.now() } : {}),
      };
      const { payload } =
        typeof opts.key === 'function'
          ? await jwtVerify(token, opts.key, verifyOpts)
          : await jwtVerify(token, opts.key as CryptoKey, verifyOpts);
      const tenantId = payload.tenant_id;
      const clientId = payload.client_id;
      if (!isUuid(tenantId) || typeof clientId !== 'string' || clientId.length === 0)
        throw new Error('token is not bound to one tenant and one client');
      return { issuer: opts.issuer, clientId, tenantId };
    },
  };
}

export { createRemoteJWKSet };
