// A small client: signs in, keeps the token, waits when it is told to, and repeats a request safely. Node.js 22, no packages.
import { createPrivateKey, randomUUID, sign } from 'node:crypto';

const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const MAX_ATTEMPTS = 5;
const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export class ApiError extends Error {
  constructor(status, problem, headers) {
    super(`${status} ${problem?.code ?? ''}`);
    this.status = status;
    /** the stable code: decide on this, never on the text */
    this.code = problem?.code;
    this.problem = problem;
    /** give this id to support */
    this.correlationId = headers.get('x-correlation-id');
  }
}

/** The kind of the key decides how it signs: EC on the curve P-256, Ed25519, or RSA. */
const ALGORITHMS = {
  ec: { alg: 'ES256', hash: 'sha256' },
  ed25519: { alg: 'EdDSA', hash: null },
  rsa: { alg: 'RS256', hash: 'sha256' },
};

export class ApiClient {
  #privateKey;
  #algorithm;
  #token;
  #tokenEndsAt = 0;

  /**
   * apiUrl: the API address. tokenUrl: the full address of the token endpoint, exactly as you were given it.
   * now and wait are only there so that a test can control the time.
   */
  constructor({ apiUrl, tokenUrl, clientId, privateKeyPem, now = Date.now, wait = sleep }) {
    this.apiUrl = apiUrl;
    this.tokenUrl = tokenUrl;
    this.clientId = clientId;
    this.now = now;
    this.wait = wait;
    this.#privateKey = createPrivateKey(privateKeyPem);
    this.#algorithm = ALGORITHMS[this.#privateKey.asymmetricKeyType];
    if (!this.#algorithm) throw new Error('use an EC (P-256), Ed25519 or RSA key');
  }

  /** A signed statement "I am this client", valid for one minute and only at the token endpoint. */
  #assertion() {
    const issuedAt = Math.floor(this.now() / 1000);
    const header = base64url({ alg: this.#algorithm.alg, typ: 'JWT' });
    const claims = base64url({
      iss: this.clientId,
      sub: this.clientId,
      aud: this.tokenUrl,
      iat: issuedAt,
      exp: issuedAt + 60,
      jti: randomUUID(),
    });
    const signature = sign(this.#algorithm.hash, Buffer.from(`${header}.${claims}`), {
      key: this.#privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${header}.${claims}.${signature.toString('base64url')}`;
  }

  /** One token for many requests: a new one is fetched a minute before the old one ends. */
  async #accessToken() {
    if (this.#token && this.now() < this.#tokenEndsAt - 60_000) return this.#token;
    const response = await this.#send(this.tokenUrl, () => ({
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_assertion_type: ASSERTION_TYPE,
        client_assertion: this.#assertion(),
      }),
    }));
    const answer = await response.json();
    if (!response.ok) throw new ApiError(response.status, answer, response.headers);
    this.#token = answer.access_token;
    this.#tokenEndsAt = this.now() + answer.expires_in * 1000;
    return this.#token;
  }

  /**
   * Sends one request and repeats it while that can help. A repeated change is safe because every attempt carries the same
   * Idempotency-Key.
   */
  async #send(url, options) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        // a merged Contact answers with a redirect: look at it, do not follow it blindly
        response = await fetch(url, { ...options(), redirect: 'manual' });
      } catch (error) {
        if (attempt === MAX_ATTEMPTS) throw error;
      }
      if (response) {
        const again = response.status === 429 || response.status >= 500 || (await isStillRunning(response));
        if (!again || attempt === MAX_ATTEMPTS) return response;
      }
      const asked = Number(response?.headers.get('retry-after'));
      const pause = asked > 0 ? asked * 1000 : 2 ** attempt * 250;
      // a little more, so that many clients do not come back at the same moment
      await this.wait(pause + Math.random() * 250);
    }
  }

  /** Returns { status, body, etag }. Throws an ApiError for every answer that is not 2xx. */
  async request(method, path, { body, ifMatch, idempotencyKey = randomUUID() } = {}) {
    const call = async () => {
      const headers = { authorization: `Bearer ${await this.#accessToken()}` };
      if (method !== 'GET') headers['idempotency-key'] = idempotencyKey;
      if (ifMatch) headers['if-match'] = ifMatch;
      if (body !== undefined) headers['content-type'] = 'application/json';
      return this.#send(this.apiUrl + path, () => ({ method, headers, body: JSON.stringify(body) }));
    };
    let response = await call();
    if (response.status === 401) {
      // the token was ended early, for example after a key change: get one new token, then give up
      this.#token = undefined;
      response = await call();
    }
    const text = await response.text();
    const answer = text ? JSON.parse(text) : null;
    if (!response.ok) throw new ApiError(response.status, answer, response.headers);
    return { status: response.status, body: answer, etag: response.headers.get('etag') };
  }

  /** Every record of a list route, page by page. */
  async *list(path) {
    let cursor = null;
    do {
      const url = new URL(path, this.apiUrl);
      url.searchParams.set('limit', '200');
      if (cursor) url.searchParams.set('cursor', cursor);
      const { body } = await this.request('GET', url.pathname + url.search);
      yield* body.data;
      cursor = body.next_cursor;
    } while (cursor !== null);
  }
}

/** 409 `request_in_progress`: the first attempt with this Idempotency-Key is still running. */
async function isStillRunning(response) {
  if (response.status !== 409) return false;
  return (await response.clone().json()).code === 'request_in_progress';
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
