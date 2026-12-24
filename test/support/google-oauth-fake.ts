// A local fake of Google's OAuth 2.0 endpoints for web server apps (M16-14a-1). It speaks the wire names of
// https://developers.google.com/identity/protocols/oauth2/web-server: the sign-in address `/o/oauth2/v2/auth` answers with
// a redirect to the return address carrying `code` and `state`, and `/token` takes `grant_type=authorization_code` (with
// the PKCE `code_verifier`) or `grant_type=refresh_token`, answering `access_token`, `expires_in`, `refresh_token`,
// `scope`, `token_type` or `{ error, error_description }`. A code works once. Error texts and answers carry planted values
// so a test can prove none of them leaks. It also has a `/revoke` path that only counts, so a test can prove we never call it.
// Development and test only: refused in production. Synthetic values only; it listens on 127.0.0.1 and nothing else.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export const FAKE_CLIENT_ID = '000000000001-synthetic0fake.apps.googleusercontent.com';
export const FAKE_CLIENT_SECRET = 'GOCSPX-synthetic-fake-secret-0001';
export const PLANTED = {
  errorText: 'PLANTED-GOOGLE-ERROR-TEXT-xyz-5555',
  extraField: 'PLANTED-GOOGLE-EXTRA-FIELD-xyz-6666',
} as const;

interface Pending {
  readonly challenge: string;
  readonly redirectUri: string;
  readonly scope: string;
  used: boolean;
}

/** One answer the next token call gets instead of the normal one. */
export type FakeTrouble =
  | {
      readonly kind: 'status';
      readonly status: number;
      readonly error?: string;
      readonly headers?: Record<string, string>;
    }
  | { readonly kind: 'hang' }
  | { readonly kind: 'redirect' }
  | { readonly kind: 'huge' }
  | { readonly kind: 'not_json' }
  | { readonly kind: 'body'; readonly json: unknown };

export class GoogleOAuthFake {
  baseUrl = '';
  readonly requests: { method: string; path: string; form: Record<string, string> }[] = [];
  /** The scope the person "grants" on the consent screen (default: what was asked). */
  grantScope: string | null = null;
  /** Leave the refresh token out of the next code answers. */
  omitRefreshToken = false;
  private server: http.Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly codes = new Map<string, Pending>();
  private readonly refreshTokens = new Map<string, string>(); // token -> granted scope
  private readonly troubles: FakeTrouble[] = [];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
      throw new Error('google-oauth-fake: development and test only');
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => this.handle(req, res, body));
    });
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  /** The next token call gets this instead of its normal answer. */
  trouble(t: FakeTrouble): void {
    this.troubles.push(t);
  }

  /** The person (or Google) ended this refresh token. */
  endRefreshToken(token: string): void {
    this.refreshTokens.delete(token);
  }

  /** Plays the browser: opens the sign-in address and follows Google's consent to the return address. */
  async consent(address: string): Promise<{ code: string; state: string }> {
    const res = await fetch(address, { redirect: 'manual' });
    const to = res.headers.get('location');
    if (res.status !== 302 || !to) throw new Error(`google-oauth-fake: no redirect (${res.status})`);
    const u = new URL(to);
    return { code: u.searchParams.get('code') ?? '', state: u.searchParams.get('state') ?? '' };
  }

  private send(
    res: http.ServerResponse,
    status: number,
    json: unknown,
    headers: Record<string, string> = {},
  ): true {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(json));
    return true;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): true {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const form = Object.fromEntries(new URLSearchParams(body));
    this.requests.push({ method: req.method ?? '', path: url.pathname, form });

    if (req.method === 'GET' && url.pathname === '/o/oauth2/v2/auth') return this.authorize(url, res);
    if (req.method === 'POST' && url.pathname === '/revoke') return this.send(res, 200, {});
    if (req.method === 'POST' && url.pathname === '/token') {
      const t = this.troubles.shift();
      if (t) return this.troubled(t, res);
      return this.token(form, res);
    }
    return this.send(res, 404, { error: 'not_found', error_description: PLANTED.errorText });
  }

  private authorize(url: URL, res: http.ServerResponse): true {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    const ok =
      q.get('client_id') === FAKE_CLIENT_ID &&
      q.get('response_type') === 'code' &&
      q.get('code_challenge_method') === 'S256' &&
      (q.get('code_challenge') ?? '').length === 43 &&
      redirectUri !== '';
    if (!ok) return this.send(res, 400, { error: 'invalid_request', error_description: PLANTED.errorText });
    const code = `4/synthetic-${randomBytes(12).toString('hex')}`;
    this.codes.set(code, {
      challenge: q.get('code_challenge') ?? '',
      redirectUri,
      scope: this.grantScope ?? q.get('scope') ?? '',
      used: false,
    });
    const to = new URL(redirectUri);
    to.searchParams.set('code', code);
    to.searchParams.set('state', q.get('state') ?? '');
    res.writeHead(302, { location: to.toString() });
    res.end();
    return true;
  }

  private troubled(t: FakeTrouble, res: http.ServerResponse): true {
    if (t.kind === 'hang') return true; // never answers; the client's deadline must end it
    if (t.kind === 'redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' });
      res.end();
      return true;
    }
    if (t.kind === 'huge') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`{"access_token":"${'a'.repeat(200_000)}"}`);
      return true;
    }
    if (t.kind === 'not_json') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html>${PLANTED.errorText}</html>`);
      return true;
    }
    if (t.kind === 'body') return this.send(res, 200, t.json);
    return this.send(
      res,
      t.status,
      { error: t.error ?? 'internal', error_description: PLANTED.errorText },
      t.headers,
    );
  }

  private token(form: Record<string, string>, res: http.ServerResponse): true {
    if (form.client_id !== FAKE_CLIENT_ID || form.client_secret !== FAKE_CLIENT_SECRET)
      return this.send(res, 401, { error: 'invalid_client', error_description: PLANTED.errorText });
    const grant = (): true =>
      this.send(res, 400, { error: 'invalid_grant', error_description: PLANTED.errorText });

    if (form.grant_type === 'authorization_code') {
      const p = this.codes.get(form.code ?? '');
      if (!p || p.used || p.redirectUri !== form.redirect_uri) return grant();
      p.used = true; // a code works once, also when the verifier is wrong
      const challenge = createHash('sha256')
        .update(form.code_verifier ?? '', 'ascii')
        .digest('base64url');
      if (challenge !== p.challenge) return grant();
      const refresh = `1//synthetic-refresh-${randomBytes(12).toString('hex')}`;
      this.refreshTokens.set(refresh, p.scope);
      return this.send(res, 200, {
        access_token: `ya29.synthetic-access-${randomBytes(12).toString('hex')}`,
        expires_in: 3599,
        ...(this.omitRefreshToken ? {} : { refresh_token: refresh }),
        scope: p.scope,
        token_type: 'Bearer',
        extra: PLANTED.extraField,
      });
    }
    if (form.grant_type === 'refresh_token') {
      const scope = this.refreshTokens.get(form.refresh_token ?? '');
      if (scope === undefined) return grant();
      return this.send(res, 200, {
        access_token: `ya29.synthetic-access-${randomBytes(12).toString('hex')}`,
        expires_in: 3599,
        scope,
        token_type: 'Bearer',
        extra: PLANTED.extraField,
      });
    }
    return this.send(res, 400, {
      error: 'unsupported_grant_type',
      error_description: PLANTED.errorText,
    });
  }
}
